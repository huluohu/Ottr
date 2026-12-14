//! Master Key 层级（spec §3）。
//!
//! 层级：系统钥匙链存 32B 随机 Master Key → 每条敏感字段独立 AES-256-GCM。
//! 全新库首开时生成新 key 写回钥匙链（用户零负担）；**已有库条目丢失时
//! 禁止静默换钥**（KeyringLost，2026-10-13 事故备案见 DEFAULT_SERVICE 注）。
//! Linux 无 Secret Service 的 fallback（加密文件 + Argon2id 主密码，
//! `Vault::unlock_with_password`）走 [`derive_key_argon2id`] 派生原语，
//! 完整文件存储在主密码模式（Task 11 安全底座）落地——见 [`keyring_available`]
//! 与 `Vault::open_auto`（store.rs）：Linux 上运行时探测 Secret Service，
//! 不可用即整库走主密码模式（库文件本身就是那份「加密文件」，无需第二层文件）。
//!
//! 可注入是纪律：真钥匙链操作在 CI/测试里不可靠，故 KeyStorage 为 trait——
//! 生产 [`KeyringStorage`]、测试 [`InMemoryStorage`]，单测一律走内存实现。

use crate::crypto::{self, Cipher};
use crate::{Result, VaultError};

/// 钥匙链 service（正式数据；Phase 0 spike 用 "ottr.spike" 与之隔离）。
///
/// ⛔ 三态命名空间强制隔离，判定只写这一处（desktop sync_git 的 SYNC_SERVICE
/// 直接引用本常量；测量态由 desktop 的 `input-trace-driver` feature 经本 crate
/// 的 `measurement-keychain` feature 打开，见 desktop/Cargo.toml）：
///   正式打包 → "ottr.dev"；`tauri dev`/devshot 等 debug 构建 → `.debug` 后缀；
///   测量构建（release 性能档 + 输入埋点驱动）→ `.measurement` 后缀——release
///   档没有 debug_assertions，不隔离的话测量构建会落到正式命名空间。
/// 事故备案（2026-10-13）：两态曾共用 "ottr.dev"——devshot 种子库（主密码
/// 模式）open 时按「迁移残留清理」删掉同名条目，正式版主密钥随之消失、全部
/// 已存凭据不可解。命名空间隔离后 dev 物理上碰不到正式钥匙。
#[cfg(feature = "measurement-keychain")]
pub const DEFAULT_SERVICE: &str = "ottr.dev.measurement";
#[cfg(all(not(feature = "measurement-keychain"), debug_assertions))]
pub const DEFAULT_SERVICE: &str = "ottr.dev.debug";
#[cfg(all(not(feature = "measurement-keychain"), not(debug_assertions)))]
pub const DEFAULT_SERVICE: &str = "ottr.dev";
/// 同一 service 下的 Master Key 条目 account。
pub const MASTER_KEY_ACCOUNT: &str = "master_key";

/// Master Key 原始字节（AES-256 密钥）。
pub type RawKey = [u8; crypto::KEY_LEN];

/// Master Key 存储后端抽象。存取的是 key 的十六进制串（钥匙链只收字符串）。
pub trait KeyStorage {
    /// `None` 表示尚未存 key。
    fn load(&self) -> Result<Option<String>>;
    fn save(&self, secret: &str) -> Result<()>;
    /// 清除条目（密钥重置/手动验证清理）。条目不存在时为 no-op。
    fn delete(&self) -> Result<()>;
}

/// 内存实现：测试与手动验证专用（绝不触碰真钥匙链）。
pub struct InMemoryStorage(std::sync::Mutex<Option<String>>);

impl InMemoryStorage {
    pub fn new() -> Self {
        Self(std::sync::Mutex::new(None))
    }

    /// 预置原始内容——构造"钥匙链条目被外部改写/损坏"场景。
    pub fn with_raw(raw: &str) -> Self {
        Self(std::sync::Mutex::new(Some(raw.to_string())))
    }
}

impl Default for InMemoryStorage {
    fn default() -> Self {
        Self::new()
    }
}

impl KeyStorage for InMemoryStorage {
    fn load(&self) -> Result<Option<String>> {
        Ok(self.0.lock().expect("in-memory storage poisoned").clone())
    }

    fn save(&self, secret: &str) -> Result<()> {
        *self.0.lock().expect("in-memory storage poisoned") = Some(secret.to_string());
        Ok(())
    }

    fn delete(&self) -> Result<()> {
        *self.0.lock().expect("in-memory storage poisoned") = None;
        Ok(())
    }
}

/// Master Key：32B 随机，钥匙链生命周期内复用。
pub struct MasterKey(RawKey);

impl MasterKey {
    /// 生产路径：系统钥匙链。
    pub fn load(service: &str) -> Result<MasterKey> {
        Self::load_with_storage(&KeyringStorage::new(service))
    }

    /// 读既有 key（**无生成语义**）。`None` = 钥匙链条目不存在——调用方必须
    /// 自行区分「全新库（可生成，走 [`Self::generate_and_store`]）」与
    /// 「已有库（禁止换钥，换钥 = 全部密文作废，见 store.rs open_with）」。
    pub fn from_stored(raw: &str) -> Result<MasterKey> {
        Ok(MasterKey(decode_key(raw)?))
    }

    /// 全新库专用：生成 32B 随机钥并写回存储。
    pub fn generate_and_store(storage: &dyn KeyStorage) -> Result<MasterKey> {
        let mut key: RawKey = [0u8; crypto::KEY_LEN];
        // OS CSPRNG 直采（BL-206，见 crypto::fill_os）：Master Key
        // 是全库信任根，不经用户态 ThreadRng 缓冲。
        crate::crypto::fill_os(&mut key);
        storage.save(&hex::encode(key))?;
        Ok(MasterKey(key))
    }

    /// 生成或复用（生成-if-missing 语义）。⛔ 仅限独立钥匙链验证工具
    /// （examples/keyring_manual.rs）——vault 打开路径**禁止**使用本函数：
    /// 已有库 + 条目丢失时它会静默生成新钥，全部既有密文随之不可解
    /// （2026-10-13 事故根因）。vault 打开走 [`Self::from_stored`] /
    /// [`Self::generate_and_store`]，由调用方显式区分全新与既有。
    pub fn load_with_storage(storage: &dyn KeyStorage) -> Result<MasterKey> {
        match storage.load()? {
            Some(raw) => Ok(MasterKey(decode_key(&raw)?)),
            None => {
                let mut key: RawKey = [0u8; crypto::KEY_LEN];
                // OS CSPRNG 直采（BL-206，见 crypto::fill_os）：Master Key
                // 是全库信任根，不经用户态 ThreadRng 缓冲。
                crate::crypto::fill_os(&mut key);
                storage.save(&hex::encode(key))?;
                Ok(MasterKey(key))
            }
        }
    }

    /// 密封器工厂（每次 open 由 Vault 调用）。
    pub fn cipher(&self) -> Cipher {
        Cipher::new(&self.0).expect("MasterKey is always 32B")
    }

    /// key 原始字节（供派生/迁移场景核对，勿落日志）。
    pub fn key(&self) -> &RawKey {
        &self.0
    }
}

fn decode_key(raw: &str) -> Result<RawKey> {
    let bytes = hex::decode(raw.trim()).map_err(|_| VaultError::CorruptedMasterKey)?;
    bytes.try_into().map_err(|_| VaultError::CorruptedMasterKey)
}

/// Argon2id 派生原语（spec §3 密钥层级图的 fallback 分支）：Linux 无 Secret
/// Service 时由主密码派生 Master Key；「主密码模式」的校验器（Task 11）同源。
/// 参数用 argon2 crate 默认（Argon2id v19, m=19MiB, t=2, p=1）——OWASP 推荐档。
/// 盐至少 8 字节；持久化场景盐必须随机生成并随密文存盘（Task 11 文件格式）。
pub fn derive_key_argon2id(password: &str, salt: &[u8]) -> Result<RawKey> {
    let mut key: RawKey = [0u8; crypto::KEY_LEN];
    argon2::Argon2::default()
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|e| VaultError::Kdf(format!("argon2id derive failed: {e}")))?;
    Ok(key)
}

/// 系统钥匙链条目操作错误 → 是否「钥匙链服务不可用」（T11 Linux fallback 的
/// 分类原语，纯函数便于跨平台单测）。分类（keyring v3 错误面）：
/// * `NoStorageAccess` / `PlatformFailure`：后端不可达——Linux 无 Secret Service
///   （gnome-keyring 未装/未起）时的典型报错 → `true`，调用方落主密码 fallback；
/// * `NoEntry`：服务正常、只是还没有条目 → `false`（钥匙链可用，正常首装路径）；
/// * `Invalid`/`BadEncoding` 等「条目内容有问题」：服务在、内容坏 → `false`
///   （不是不可用，走 CorruptedMasterKey 显式报错，绝不静默 fallback 掩盖）。
pub fn keyring_error_is_unavailable(e: &keyring::Error) -> bool {
    matches!(
        e,
        keyring::Error::NoStorageAccess(_) | keyring::Error::PlatformFailure(_)
    )
}

/// 运行时探测系统钥匙链是否可用（T11 Linux fallback 判定点）。探测动作 =
/// 对 Master Key 条目做一次无副作用的 `get_password`：
/// * `Ok(_)`（已有条目）或 `NoEntry`（服务正常、首装无条目）→ 可用；
/// * [`keyring_error_is_unavailable`] 命中 → 不可用。
///   其余错误（条目损坏等）按「可用」返回——损坏要在正式 load 路径显式报错，
///   探测不做越界诊断（单一职责：只回答「服务通不通」）。
pub fn keyring_available() -> bool {
    let entry = match keyring::Entry::new(DEFAULT_SERVICE, MASTER_KEY_ACCOUNT) {
        Ok(e) => e,
        Err(e) => return !keyring_error_is_unavailable(&e),
    };
    match entry.get_password() {
        Ok(_) | Err(keyring::Error::NoEntry) => true,
        Err(e) => !keyring_error_is_unavailable(&e),
    }
}

/// 系统钥匙链后端（keyring v3，平台 feature 见 Cargo.toml 三段 target 声明）。
/// 只在真实运行时使用；自动化测试一律走 [`InMemoryStorage`]（CI 无桌面环境/
/// 钥匙链不可靠，见 Phase 0 Task 11 经验），真钥匙链验证走
/// `examples/keyring_manual.rs` 手动跑。
pub struct KeyringStorage {
    service: String,
    account: &'static str,
}

impl KeyringStorage {
    pub fn new(service: &str) -> Self {
        Self {
            service: service.to_string(),
            account: MASTER_KEY_ACCOUNT,
        }
    }

    /// 同一 service 下的其他条目（vault_reset 清同步口令条目用——重置必须
    /// 覆盖本应用在该 service 下的全部钥匙链条目，T5 评审 P1）。account 收
    /// `&'static str` 与既有字段一致；NoEntry→Ok 幂等由 delete 共享。
    pub fn with_account(service: &str, account: &'static str) -> Self {
        Self {
            service: service.to_string(),
            account,
        }
    }

    fn entry(&self) -> Result<keyring::Entry> {
        Ok(keyring::Entry::new(&self.service, self.account)?)
    }
}

impl KeyStorage for KeyringStorage {
    fn load(&self) -> Result<Option<String>> {
        match self.entry()?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            // keyring v3：无条目 = NoEntry（v2 的 Bad* 系列已拆分）。
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    fn save(&self, secret: &str) -> Result<()> {
        let entry = self.entry()?;
        // 已有条目时 set_password 会失败（平台行为不一），先删再存保证幂等。
        let _ = entry.delete_credential();
        Ok(entry.set_password(secret)?)
    }

    fn delete(&self) -> Result<()> {
        let entry = self.entry()?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
}

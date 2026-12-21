// 设置页「更新」分组（2026-10-09；2026-10-10 改造为 updateStore 消费面；
// 2026-10-13 v2 重排；2026-12-21 并入设置页统一版式）：检查按钮在小标题
// 右侧，状态文案与动作在自动检查频率行下的状态行，
// 发现新版为 accent 弱底单行条（文案左、按钮右），替代原 wizard-step 大空盒。
// 版本号不在本组件显示（关于卡已有，去重复）。便携版（exe 旁 portable.flag）
// 检查入口就地换手动指引 + 「打开下载页」直达 Releases（更新 = 手动换包）。
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { vaultApi } from "../vault/api";
import {
  applyAutoCheckSetting,
  DEFAULT_INTERVAL_HOURS,
  encodeSetting,
  INTERVAL_HOURS,
  parseSetting,
  SETTING_UPDATE_CHECK_MODE,
  type AutoCheckSetting,
} from "./autoCheck";
import { useUpdateStore } from "./updateStore";
import { SettingsGroup, SettingsRow, SettingsSub, StatusText } from "../ui/SettingsGroup";

/** 下拉档位（2026-10-29 用户需求：定时检查增密 1/3/8/15/24 小时）。
 *  顺序 = 关闭 → 启动时检查 → 定时检查由密到疏。 */
const AUTO_CHECK_OPTIONS: readonly AutoCheckSetting[] = [
  { kind: "off", hours: DEFAULT_INTERVAL_HOURS },
  { kind: "startup", hours: DEFAULT_INTERVAL_HOURS },
  ...INTERVAL_HOURS.map((hours) => ({ kind: "interval" as const, hours })),
];

export function UpdateCheck() {
  const { t } = useTranslation();
  const portable = useUpdateStore((s) => s.portable);
  const phase = useUpdateStore((s) => s.phase);
  const loadCurrent = useUpdateStore((s) => s.loadCurrent);
  const checkForUpdate = useUpdateStore((s) => s.checkForUpdate);
  const downloadAndInstall = useUpdateStore((s) => s.downloadAndInstall);
  const restartNow = useUpdateStore((s) => s.restartNow);
  // 自动检查频率（vault settings update.check_mode；null = 未拉到/非 Tauri）
  const [autoCheck, setAutoCheck] = useState<AutoCheckSetting | null>(null);

  useEffect(() => {
    loadCurrent();
    // Promise.resolve 兜底：测试 mock 对未列命令返回 undefined（非 thenable，
    // 同 hostkey 巡检状态读取的既有先例）。
    Promise.resolve(vaultApi.settings.get<string>(SETTING_UPDATE_CHECK_MODE))
      .then((raw) => setAutoCheck(parseSetting(raw)))
      .catch(() =>
        setAutoCheck({ kind: "off", hours: DEFAULT_INTERVAL_HOURS }),
      );
  }, [loadCurrent]);

  // 2026-12-21 设置页统一版式：本组件自成一个「更新」分组——「检查更新」在
  // 小标题右侧（分组动作），自动检查频率是一行设置，状态（进度 / 已最新 /
  // 装完重启 / 出错重试）是隶属这一行的状态行；发现新版是卡片底部的一条。
  const title = t("settings.groupUpdate");
  return (
    <div data-testid="update-check">
      {portable === true ? (
        // 便携版：无安装器/updater 签名件，检查更新没有意义——指引 + 直达
        // Releases 链接（html 链接与关于卡仓库链接同模式，系统浏览器打开）。
        <SettingsGroup title={title} testid="update-group">
          <SettingsSub testid="update-portable-hint">
            <span>
              {t("update.portableHint")}{" "}
              <a
                href="https://github.com/huluohu/Ottr/releases/latest"
                target="_blank"
                rel="noreferrer"
                data-testid="update-portable-link"
              >
                {t("update.openDownloadPage")}
              </a>
            </span>
          </SettingsSub>
        </SettingsGroup>
      ) : (
        <SettingsGroup
          title={title}
          testid="update-group"
          actions={
            <button
              type="button"
              className="btn btn-tonal"
              data-testid="update-check-button"
              disabled={
                phase.kind === "checking" ||
                phase.kind === "downloading" ||
                phase.kind === "installed"
              }
              onClick={() => void checkForUpdate()}
            >
              {phase.kind === "checking" ? t("update.checking") : t("update.check")}
            </button>
          }
        >
          {/* 自动检查频率（2026-10-13 用户需求）：即改即存即生效（autoCheck
              模块重臂计时）；便携版随整个检查区隐藏（无 updater 无意义）。
              2026-10-29 增密档位：定时检查 1/3/8/15/24 小时。 */}
          {autoCheck !== null && (
            <SettingsRow label={t("update.autoCheck")} testid="update-auto-check-row">
              <select
                data-testid="update-auto-check"
                value={encodeSetting(autoCheck)}
                onChange={(e) => {
                  const setting = parseSetting(e.currentTarget.value);
                  setAutoCheck(setting);
                  void vaultApi.settings
                    .set(SETTING_UPDATE_CHECK_MODE, encodeSetting(setting))
                    .catch(() => {
                      // 写入失败回落旧值（Rust validate 是权威；失败原因罕见）
                      setAutoCheck(autoCheck);
                    });
                  void applyAutoCheckSetting(setting);
                }}
              >
                {AUTO_CHECK_OPTIONS.map((o) => (
                  <option key={encodeSetting(o)} value={encodeSetting(o)}>
                    {o.kind === "interval"
                      ? t("update.autoCheck_interval", { hours: o.hours, count: o.hours })
                      : t(`update.autoCheck_${o.kind}`)}
                  </option>
                ))}
              </select>
            </SettingsRow>
          )}
          {/* 状态行：进度 / 已最新 / 装完重启 / 出错重试。状态文案弹性占满、
              动作钮右靠——与相邻行（自动检查 select 右缘）同栅格（2026-10-18
              用户反馈：立即重启悬在半空不对齐）。 */}
          {phase.kind === "downloading" && (
            <SettingsSub testid="update-progress">
              <span className="settings-hint">
                {phase.total
                  ? t("update.downloadingOf", {
                      received: Math.round(phase.received / 1024),
                      total: Math.round(phase.total / 1024),
                    })
                  : t("update.downloading")}
              </span>
            </SettingsSub>
          )}
          {phase.kind === "uptodate" && (
            <SettingsSub testid="update-uptodate">
              <StatusText tone="ok">{t("update.upToDate")}</StatusText>
            </SettingsSub>
          )}
          {/* 装完：提示 + 「立即重启」就地生效（restartNow 的 invoke 永不
              resolve——Rust 侧 AppHandle::restart diverges，预期形态）。
              按钮用默认次级样式（2026-10-16 用户反馈：btn-accent 与检查
              更新同权重喧宾夺主——主动作只有「检查更新」）。 */}
          {phase.kind === "installed" && (
            <SettingsSub>
              <span className="settings-hint" data-testid="update-installed">
                {t("update.installed")}
              </span>
              <span className="spacer" />
              <button type="button" data-testid="update-restart" onClick={restartNow}>
                {t("update.restartNow")}
              </button>
            </SettingsSub>
          )}
          {phase.kind === "error" && (
            <SettingsSub>
              {/* 原始报错（reqwest 的「error sending request for url (…)」）
                  只进 title 悬停提示——正文是人话，细节供排查（2026-11-03）。 */}
              <span className="form-error" data-testid="update-error" title={phase.detail}>
                {phase.message}
              </span>
              {/* 失败后可当场重试（不必再点同一个「检查更新」按钮）。 */}
              <button type="button" data-testid="update-retry" onClick={() => void checkForUpdate()}>
                {t("update.retry")}
              </button>
            </SettingsSub>
          )}
          {/* 发现新版：accent 弱底单行条（文案左、安装钮右），一行解决不铺开 */}
          {phase.kind === "available" && (
            <div className="update-available" data-testid="update-available">
              <span>{t("update.available", { version: phase.version })}</span>
              <button
                type="button"
                className="btn-accent"
                data-testid="update-install"
                onClick={() => void downloadAndInstall()}
              >
                {t("update.downloadInstall")}
              </button>
            </div>
          )}
        </SettingsGroup>
      )}
    </div>
  );
}

// 悬浮球可见性诊断行（2026-11-28 v1.7.14 用户报障「更新后悬浮球哪去了」）：
// 球有十道可见性门（终端视图/开关/会话活性/面板/弹窗/锁屏/初始化/Otty 时刻/
// toast/本次运行已隐藏），任一关着球就卸载且**此前毫无解释**——设置页开关
// 又在「设置未加载完成」时谎报为开（?? true），「显示开 + 球不在」的组合
// 让「球去哪了」无法自查。本组件在设置页开关行下显示**第一扇关着的门**：
// 开关关着或球本应在场时不占行。
//
// 与 AskOttrOrb 的可见性门保持同一读法与同一顺序（两处需同改——门列表
// 见 AskOttrOrb.tsx 文件头注释）。例外：本行住在设置窗里，设置窗自身占着的
// 弹窗槽不算门（否则健康态也恒占一行，且遮住后面的门）。
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkspaceStore } from "../workspace/workspaceStore";
import { useModalStore } from "../ui/modalStore";
import { useOttyStore } from "../ui/otty/ottyStore";
import { useToastStore } from "../ui/toastStore";
import { useVaultLockStore } from "../security/VaultLockStore";
import { useVaultInitGate } from "../security/VaultInitGate";
import { useSessionStore } from "../session/SessionStore";
import { captureAiTarget, isAiTargetLive, isTerminalSession, resolveFocusedTerminal } from "../session/aiTarget";
import { useAiStore } from "./aiStore";
import { useOrbStore } from "./orbStore";
import { vaultApi } from "../vault/api";

/** vault settings 键（单一来源 = orbStore ORB_SETTING_KEY；本地字面量避免
 * 消费侧被部分 mock 时连带炸——SecuritySettings.test 只 mock setEnabled 面）。 */
const ORB_SETTING_KEY_LOCAL = "ui.askOttrOrb";

export function OrbVisibilityHint() {
  const { t } = useTranslation();
  // --- 与 AskOttrOrb 同款订阅（同序） ---
  const mainView = useWorkspaceStore((s) => s.mainView);
  const orbEnabled = useOrbStore((s) => s.enabled);
  const orbDismissed = useOrbStore((s) => s.dismissed);
  const activeModal = useModalStore((s) => s.active);
  const lockPhase = useVaultLockStore((s) => s.phase);
  const initPhase = useVaultInitGate((s) => s.phase);
  const focused = useSessionStore((s) => resolveFocusedTerminal(s));
  // 聚焦会话原貌（只滤 ftp/ftps；不滤连接态）——与 AskOttrOrb 的置灰态判定
  // 同源：未连接但有聚焦终端会话 = 球**置灰在场**（可见），不算被门挡住。
  const focusedAny = useSessionStore((s) => {
    const id = s.activeId != null ? (s.activePane[s.activeId] ?? s.activeId) : null;
    if (id == null) return null;
    const session = s.sessions.find((x) => x.id === id);
    return session != null && isTerminalSession(session) ? session : null;
  });
  const target = useMemo(() => (focused ? captureAiTarget(focused) : null), [focused]);
  const targetLive = useSessionStore((s) => (target ? isAiTargetLive(target, s) : false));
  const panelOpen = useAiStore((s) =>
    focused != null ? s.sessions[focused.id]?.request != null : false,
  );
  const ottyMomentActive = useOttyStore((s) => s.current !== null);
  const toastVisible = useToastStore((s) => s.toasts.length > 0);
  // 设置真源对比（2026-11-28「更新后球哪去了」排障）：镜像显示开 ≠ 落库开
  // ——落库失败时镜像不回滚（体验裁定），重启后以 vault 为准，「开关显示开
  // + 球不在」的分裂由此而来。诊断行挂载即读一次真值。
  const [savedValue, setSavedValue] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    // Promise.resolve 归一化：消费侧 mock/非 Tauri 环境下 get 可能返回非
    // Promise（orbStore enqueueSave 同款纪律），不归一化会炸整个设置页挂载。
    void Promise.resolve(vaultApi.settings.get<boolean>(ORB_SETTING_KEY_LOCAL))
      .then((v) => {
        if (alive) setSavedValue(typeof v === "boolean" ? v : null);
      })
      .catch(() => {
        if (alive) setSavedValue(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  // 设置未加载完成（null）：开关显示的是默认值占位——如实告知。
  if (orbEnabled === null) {
    return (
      <p className="settings-hint" data-testid="orb-visibility-reason">
        {t("ai.orbLoadingHint")}
      </p>
    );
  }
  // 开关关着：开关本身就是解释，不占诊断行——但若镜像开而真源关（保存
  // 失败/时序分裂），这正是「显示开 + 球不在」的元凶，必须显式揭示。
  if (orbEnabled === false) {
    if (savedValue === true) {
      return (
        <p className="settings-hint" data-testid="orb-visibility-reason">
          {t("ai.orbSaveMismatchHint")}
        </p>
      );
    }
    return null;
  }

  // 逐门找第一扇关着的门（顺序与 AskOttrOrb 可见性门一致）。
  let reason: string | null = null;
  if (orbDismissed) {
    reason = t("ai.orbHiddenNowHint");
  } else if (mainView !== "terminal") {
    reason = t("ai.orbViewHint");
  } else if (!target || !targetLive) {
    // 未连接但有聚焦终端会话 = 球置灰在场（可见），不算被挡；真正一颗球
    // 都没有（空态 / ftp 纯文件会话 / 聚焦失效）才解释会话门。
    if (focusedAny == null) reason = t("ai.orbNoLiveSessionHint");
  } else if (panelOpen) {
    reason = t("ai.orbPanelHint");
  } else if (activeModal !== null && activeModal !== "settings") {
    // 本诊断行就住在设置窗里：设置窗自身恒占着弹窗槽，把它算作一扇门的话
    // 健康态也会常驻一行「弹窗关闭后回到终端」，还把后面的门（瞬态避让）全
    // 遮住（2026-12-04 全项目审计）。
    reason = t("ai.orbModalHint");
  } else if (lockPhase === "locked") {
    reason = t("ai.orbLockHint");
  } else if (initPhase !== "ready") {
    reason = t("ai.orbInitHint");
  } else if (ottyMomentActive || toastVisible) {
    reason = t("ai.orbTransientHint");
  }
  if (reason === null) {
    // 十门全过 = 球本应在场——若仍不可见，真源分裂是最可能的元凶。
    if (savedValue === false) {
      return (
        <p className="settings-hint" data-testid="orb-visibility-reason">
          {t("ai.orbSaveMismatchHint")}
        </p>
      );
    }
    return null;
  }
  return (
    <p className="settings-hint" data-testid="orb-visibility-reason">
      {reason}
    </p>
  );
}

// 悬浮球可见性诊断行（2026-11-28 v1.7.14 用户报障「更新后悬浮球哪去了」）：
// 球有十道可见性门（终端视图/开关/会话活性/面板/弹窗/锁屏/初始化/Otty 时刻/
// toast/本次运行已隐藏），任一关着球就卸载且**此前毫无解释**——设置页开关
// 又在「设置未加载完成」时谎报为开（?? true），「显示开 + 球不在」的组合
// 让「球去哪了」无法自查。本组件在设置页开关行下显示**第一扇关着的门**：
// 开关关着或球本应在场时不占行。
//
// 与 AskOttrOrb 的可见性门保持同一读法与同一顺序（两处需同改——门列表
// 见 AskOttrOrb.tsx 文件头注释）。
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useWorkspaceStore } from "../workspace/workspaceStore";
import { useModalStore } from "../ui/modalStore";
import { useOttyStore } from "../ui/otty/ottyStore";
import { useToastStore } from "../ui/toastStore";
import { useVaultLockStore } from "../security/VaultLockStore";
import { useVaultInitGate } from "../security/VaultInitGate";
import { useSessionStore } from "../session/SessionStore";
import { captureAiTarget, isAiTargetLive, resolveFocusedTerminal } from "../session/aiTarget";
import { useAiStore } from "./aiStore";
import { useOrbStore } from "./orbStore";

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
  const target = useMemo(() => (focused ? captureAiTarget(focused) : null), [focused]);
  const targetLive = useSessionStore((s) => (target ? isAiTargetLive(target, s) : false));
  const panelOpen = useAiStore((s) =>
    focused != null ? s.sessions[focused.id]?.request != null : false,
  );
  const ottyMomentActive = useOttyStore((s) => s.current !== null);
  const toastVisible = useToastStore((s) => s.toasts.length > 0);

  // 设置未加载完成（null）：开关显示的是默认值占位——如实告知。
  if (orbEnabled === null) {
    return (
      <p className="settings-hint" data-testid="orb-visibility-reason">
        {t("ai.orbLoadingHint")}
      </p>
    );
  }
  // 开关关着：开关本身就是解释，不占诊断行。
  if (orbEnabled === false) return null;

  // 逐门找第一扇关着的门（顺序与 AskOttrOrb 可见性门一致）。
  let reason: string | null = null;
  if (orbDismissed) {
    reason = t("ai.orbHiddenNowHint");
  } else if (mainView !== "terminal") {
    reason = t("ai.orbViewHint");
  } else if (!target || !targetLive) {
    reason = t("ai.orbNoLiveSessionHint");
  } else if (panelOpen) {
    reason = t("ai.orbPanelHint");
  } else if (activeModal !== null) {
    reason = t("ai.orbModalHint");
  } else if (lockPhase === "locked") {
    reason = t("ai.orbLockHint");
  } else if (initPhase !== "ready") {
    reason = t("ai.orbInitHint");
  } else if (ottyMomentActive || toastVisible) {
    reason = t("ai.orbTransientHint");
  }
  if (reason === null) return null; // 全过 = 球本应在场，不占行
  return (
    <p className="settings-hint" data-testid="orb-visibility-reason">
      {reason}
    </p>
  );
}

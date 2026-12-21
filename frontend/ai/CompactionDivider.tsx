// 时间线里的「压缩分隔行」（2026-12-18 用户需求「聊天要支持自动压缩上下文」）。
//
// 被压缩的轮段仍留在时间线上，只是从某一处开始、更早的对话不再逐字发给模型——这条
// 分隔行就放在那个交界处，写明压缩了多少轮；摘要默认收起，点一下可以看正文。
// 纯展示组件：轮数与摘要正文由调用方从会话状态里取。
import { useState } from "react";
import { useTranslation } from "react-i18next";

export function CompactionDivider({ turns, summary }: { turns: number; summary: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="ai-compact-divider" data-testid="ai-compact-divider">
      <div className="ai-compact-divider-row">
        <span className="ai-compact-divider-line" aria-hidden="true" />
        <span className="ai-compact-divider-text">{t("ai.compact.divider", { n: turns })}</span>
        <button
          type="button"
          className="ai-compact-toggle"
          data-testid="ai-compact-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t("ai.compact.hide") : t("ai.compact.show")}
        </button>
        <span className="ai-compact-divider-line" aria-hidden="true" />
      </div>
      {open && (
        <div className="ai-compact-summary" data-testid="ai-compact-summary">
          <b>{t("ai.compact.summaryTitle")}</b>
          <div className="ai-compact-summary-text">{summary}</div>
        </div>
      )}
    </div>
  );
}

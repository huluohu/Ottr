// AI 输出代码块的复制按钮（2026-11-28 用户反馈：对话输出的各类代码块增加
// 复制 icon）。走 ui/clipboard 的 copyText 单一出口——全局「剪贴板自动清空」
// 语义对 AI 输出的复制同样生效（与凭据复制同一条纪律，无例外面）。
//
// 视觉：小图标钮，复制成功短暂切换 ✓（本地 state，1.2s 回落）；行内形态
// （CodeBlockRow 头部）与浮动形态（代码块容器右上 hover 显现）共用本组件，
// 由 className 区分。
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { copyText } from "../ui/clipboard";

export function CopyButton({
  text,
  testid,
  className,
  float = false,
}: {
  text: string;
  testid?: string;
  className?: string;
  /** 浮动形态：绝对定位在 ai-copyable 容器右上，hover 显现。 */
  float?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  async function onClick() {
    try {
      await copyText(text);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1200);
    } catch {
      // 写剪贴板失败（内核拒绝等）：不弹错（轻量面），按钮不切换即可感知
    }
  }

  return (
    <button
      type="button"
      className={`ai-copy-btn${float ? " ai-copy-float" : ""}${copied ? " copied" : ""}${
        className ? ` ${className}` : ""
      }`}
      data-testid={testid}
      aria-label={copied ? t("ai.copied") : t("ai.copy")}
      title={copied ? t("ai.copied") : t("ai.copy")}
      onClick={() => void onClick()}
    >
      {copied ? "✓" : "⧉"}
    </button>
  );
}

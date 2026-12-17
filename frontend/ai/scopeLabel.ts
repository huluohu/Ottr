// AI 面板头部的目标名。
import i18n from "../i18n";
import type { AiScope } from "./sessionApi";

/**
 * 面板头部显示的目标名：本地会话 → 「本机」；远程 → `user@host`。
 *
 * 本地会话的 `endpoint` 是后端给的占位串 `local`，直接拼会显示成英文，
 * 也没说清这是用户自己的机器。
 */
export function aiScopeHeading(scope: AiScope): string {
  if (scope.kind === "local") return i18n.t("ai.headerLocalTarget");
  return `${scope.username ? `${scope.username}@` : ""}${scope.endpoint}`;
}

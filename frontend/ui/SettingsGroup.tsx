// SettingsGroup（2026-10-31 用户需求：设置页参照系统设置类应用版式重组；
// 2026-12-21 用户需求「每个页签下的设置项合理分组、优化样式」——九个页签统一走
// 这一套）——「组名小标题 + 卡面（行集合）」两段式：组间留白区分语义组，组内
// 发丝线分隔各个选项行；控件一律右靠，与参考版式的右缘栅格一致。
//
// 一套版式的四条规矩（样式在 25-base-controls.css「设置页统一版式」）：
//   * 一行一个设置：名称（可带 ⓘ）在左、控件在右，单位是数字框后的 Unit；
//   * 分组的动作（添加 / 立即同步 / 检查更新）放小标题右侧的 actions；
//   * 渠道、模型服务、服务器这类列表一行一条，用 SettingsItem，操作不换行；
//   * 隶属上一行的状态用 SettingsSub，较长的说明用分组的 description。
import type { FormEventHandler, ReactNode } from "react";

import { InfoHint } from "./InfoHint";

/** 卡面本身是表单时（同步通道这类整卡提交的分组）的表单属性。 */
export interface SettingsGroupForm {
  /** 追加到卡面上的类名（给本页专属规则用）。 */
  className?: string;
  onSubmit: FormEventHandler<HTMLFormElement>;
}

export interface SettingsGroupProps {
  /** 组名（如「窗口」「终端」）。 */
  title: ReactNode;
  /** 组名旁的 ⓘ 说明（解释整组）。 */
  hint?: string;
  /** 小标题下的一行说明。 */
  description?: ReactNode;
  /** 小标题右侧的动作（添加 / 立即同步 / 检查更新…）。 */
  actions?: ReactNode;
  children: ReactNode;
  testid?: string;
  /** 传了它，卡面就用 <form> 承载（回车提交仍是表单语义），行样式不变。 */
  form?: SettingsGroupForm;
}

export function SettingsGroup({ title, hint, description, actions, children, testid, form }: SettingsGroupProps) {
  const card = form ? (
    <form
      className={form.className ? `settings-card ${form.className}` : "settings-card"}
      onSubmit={form.onSubmit}
      noValidate
    >
      {children}
    </form>
  ) : (
    <div className="settings-card">{children}</div>
  );
  return (
    <section className="settings-group" data-testid={testid}>
      <div className="settings-group-head">
        <h4 className="settings-group-title">
          {title}
          {hint ? <InfoHint text={hint} /> : null}
        </h4>
        {actions ? <div className="settings-group-actions">{actions}</div> : null}
      </div>
      {description ? <p className="settings-group-desc">{description}</p> : null}
      {card}
    </section>
  );
}

export interface SettingsRowProps {
  /** 设置名称。 */
  label: ReactNode;
  /** 名称旁的 ⓘ 说明（解释这一项）。 */
  hint?: string;
  /** ⓘ 的无障碍名，缺省取说明前 40 字。 */
  hintLabel?: string;
  /** 右侧控件。 */
  children?: ReactNode;
  testid?: string;
}

/** 一行一个设置：名称 + ⓘ 在左，控件在右。 */
export function SettingsRow({ label, hint, hintLabel, children, testid }: SettingsRowProps) {
  return (
    <div className="settings-row" data-testid={testid}>
      {/* 名称与 ⓘ 同组：ⓘ 紧跟名称文字，而不是被弹开的名称列推到控件旁。 */}
      <span className="settings-label">
        <span>{label}</span>
        {hint ? <InfoHint text={hint} label={hintLabel} /> : null}
      </span>
      {children}
    </div>
  );
}

export interface SettingsItemProps {
  /** 最左侧的开关 / 勾选框（直接作为条目的子元素排版）。 */
  leading?: ReactNode;
  /** 名称（第一行）。 */
  name: ReactNode;
  /** 名称下的灰字说明（第二行）。 */
  meta?: ReactNode;
  /** 右侧操作，不换行。 */
  actions?: ReactNode;
  /** 说明占满整行（下面还要放输入框等控件时用）。 */
  wideMeta?: boolean;
  /** 条目停用中：名称与说明弱化（操作钮不弱化，仍要点得了）。 */
  dimmed?: boolean;
  testid?: string;
}

/** 列表条目：开关 / 名称 / 灰字说明 / 操作，一行一条。 */
export function SettingsItem({ leading, name, meta, actions, wideMeta, dimmed, testid }: SettingsItemProps) {
  const cls = ["settings-item", leading ? null : "no-leading", wideMeta ? "wide-meta" : null]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={cls} data-dimmed={dimmed ? "true" : undefined} data-testid={testid}>
      {leading}
      <span className="settings-item-name">{name}</span>
      {meta ? <span className="settings-item-meta">{meta}</span> : null}
      {actions ? <span className="settings-item-actions">{actions}</span> : null}
    </div>
  );
}

/** 隶属上一行的状态行（不另起一条设置）。 */
export function SettingsSub({ children, testid }: { children: ReactNode; testid?: string }) {
  return (
    <div className="settings-sub" data-testid={testid}>
      {children}
    </div>
  );
}

/** 卡片底部的按钮区（表单的「测试连接」「保存」靠右）。 */
export function SettingsFoot({ children }: { children: ReactNode }) {
  return <div className="settings-foot">{children}</div>;
}

/** 没有数据时卡片里的一行提示。 */
export function SettingsEmpty({ children }: { children: ReactNode }) {
  return <div className="settings-empty">{children}</div>;
}

export type StatusTone = "ok" | "danger";

/** 运行状态：圆点 + 文字（监听中 / 已停止 / 已禁用）。 */
export function StatusText({ tone, children }: { tone?: StatusTone; children: ReactNode }) {
  return (
    <span className="settings-status" data-tone={tone}>
      {children}
    </span>
  );
}

/** 数字框后面的单位（秒 / tokens）。 */
export function Unit({ children }: { children: ReactNode }) {
  return <span className="settings-unit">{children}</span>;
}

/** 模式或取值的描边小标签（系统钥匙链 / 已存钥匙链）。 */
export function SettingsTag({ children }: { children: ReactNode }) {
  return <span className="settings-tag">{children}</span>;
}

/** 身份标记的实心小胶囊（「默认」）。 */
export function SettingsPill({ children }: { children: ReactNode }) {
  return <span className="settings-pill">{children}</span>;
}

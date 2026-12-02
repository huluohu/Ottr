// 应用级侧栏（2026-10-10 壳层重构；2026-10-16 视觉重设计 M3 瘦身）：
// 主机区（HostTree 原样嵌入：分组树/导入/分组悬停加主机）。原功能导航与
// 底部快捷菜单已迁 app/IconRail（48px 图标轨 + Otty 球设置入口，入口从
// 「藏」变「露」）；主机面板宽度仍由 App 侧 resizer 持有。展开态搜索行
// 2026-11-27 移除（与顶栏 ⌘K 胶囊是同一命令面板双入口，⌘K 收口到顶栏）。
// 折叠语义（2026-12-02 用户裁定）：折叠 = **完全收起**——App 层折叠时不再
// 挂载本组件（旧 64px 胶囊列已退役），展开入口移到图标轨（rail-expand-sidebar）。
import { type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { HostTree, type HostTreeProps } from "../hosts/HostTree";

export interface SidebarProps extends HostTreeProps {
  /** 壳层宽度（App 侧拖拽 resizer 持有）。 */
  style?: CSSProperties;
  /** 展开态「折叠」按钮回调（2026-11-13 用户要求：菜单栏/侧栏要能折叠/
   *  展开——此前展开态**没有任何可点的折叠入口**，只能记 ⌘\ 或翻菜单）。
   *  折叠后的展开入口在图标轨（2026-12-02 裁定）。 */
  onCollapse?: () => void;
  /** macOS 融合式标题栏（2026-10-14）：顶部让出红绿灯区并铺拖拽面。
   * Win/Linux 自绘标题栏承担窗口壳，不注入。 */
  titlebarInset?: boolean;
  /** ⌘K 全局搜索（命令面板：主机 + 命令）。 */
  onQuickConnect: () => void;
  /** 新建分组：HostTree 分组输入展开（信号递增链）。 */
  onNewGroup: () => void;
}

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

function FolderPlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4.5c0-.8.7-1.5 1.5-1.5h2.6l1.4 1.6h5c.8 0 1.5.7 1.5 1.5v5.4c0 .8-.7 1.5-1.5 1.5h-9C2.7 13 2 12.3 2 11.5v-7Z" />
      <path d="M8 7.2v3.2M6.4 8.8h3.2" />
    </svg>
  );
}

/** 折叠图标（向左收拢的侧栏）：与图标轨的展开钮成对（2026-12-02 裁定）。 */
function CollapseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.2" y="3" width="11.6" height="10" rx="1.6" />
      <path d="M6.4 3v10M8.6 6.4 6.9 8l1.7 1.6" />
    </svg>
  );
}

export function Sidebar({
  style,
  onCollapse,
  titlebarInset,
  onQuickConnect,
  onNewGroup,
  onAdd,
  ...tree
}: SidebarProps) {
  const { t } = useTranslation();

  return (
    <aside className="sidebar sidebar-v2" style={style} data-testid="app-sidebar">
      {/* 融合式标题栏拖拽面（mac 专属注入）：覆盖侧栏顶部红绿灯让位区。
          data-tauri-drag-region 只在命中本元素时起拖——无子元素不挡交互。 */}
      {titlebarInset && (
        <div className="titlebar-inset" data-tauri-drag-region aria-hidden="true" />
      )}
      {/* 搜索行已移除（2026-11-27 用户反馈「顶栏与侧栏搜索重复」）：侧栏
          搜索行与顶栏 ⌘K 胶囊是同一命令面板的双入口，⌘K 收口到顶栏。
          折叠胶囊保留一枚小搜索圆钮（图标钮形态，窄栏可用）。 */}
      {/* 主机区头部：区段标签 + 安静图标钮（新建入口，2026-10-10 深夜布局
          裁定——描边盒三连改区段头图标；分组点击展开树内 inline 输入）。 */}
      <div className="sidebar-section-head">
        <span className="sidebar-section-title">{t("hostTree.sectionTitle")}</span>
        <button
          type="button"
          className="sidebar-section-btn"
          data-testid="sidebar-add-host"
          title={t("hostTree.addHost")}
          aria-label={t("hostTree.addHost")}
          onClick={() => onAdd?.(null)}
        >
          <PlusIcon />
        </button>
        <button
          type="button"
          className="sidebar-section-btn"
          data-testid="sidebar-add-group"
          title={t("hostTree.addGroup")}
          aria-label={t("hostTree.addGroup")}
          onClick={onNewGroup}
        >
          <FolderPlusIcon />
        </button>
        {onCollapse && (
          // 折叠入口（2026-11-13 用户要求：侧栏要能折叠/展开）。此前展开态
          // 没有任何可点的折叠口，只能记 ⌘\ 或翻菜单——而胶囊态却能一键展开，
          // 两个方向不对称。放区段头行尾（安静图标钮，同新建/新建分组一档）。
          <button
            type="button"
            className="sidebar-section-btn sidebar-collapse-btn"
            data-testid="sidebar-collapse"
            title={t("sidebar.collapse")}
            aria-label={t("sidebar.collapse")}
            onClick={onCollapse}
          >
            <CollapseIcon />
          </button>
        )}
      </div>
      <div className="sidebar-hosts">
        <HostTree {...tree} onAdd={onAdd} />
      </div>
    </aside>
  );
}

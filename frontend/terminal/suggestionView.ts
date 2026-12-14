// 灰字视图（终端灰色建议的绘制面）：把候选后缀画成 xterm 装饰。
// 只负责装饰的建立、销毁与上色；画什么、画在哪一列由 suggestion.ts 决定。
import { clipToCells, type GhostDecoration, type GhostMarker, type GhostTerm } from "./completion";

/** 默认灰字颜色（主题未取到 brightBlack 时的兜底）。 */
const DEFAULT_COLOR = "#808080";
/** 灰字元素的类名（样式钩子；xterm-decoration 的定位类由 xterm 自己加）。 */
const GHOST_CLASS = "ottr-ghost";

/** 灰字视图：同一时刻至多一个装饰，换内容即销毁旧装饰再登记新装饰。 */
export class SuggestionView {
  private decoration: GhostDecoration | null = null;
  private marker: GhostMarker | null = null;
  private current: string | null = null;
  private column = 0;
  private isRendered = false;
  private color = DEFAULT_COLOR;

  constructor(private readonly term: GhostTerm) {}

  /** 实际画出的灰字文本（终端右缘放不下整个候选时是截短后的）；没有活装饰 → null。 */
  get suffix(): string | null {
    return this.current;
  }

  /** 灰字已画到屏幕上（装饰的渲染回调已触发且元素可见）。 */
  get rendered(): boolean {
    return this.isRendered;
  }

  /** ghost 灰字颜色（语义令牌：主题 ANSI brightBlack = 注释灰）。 */
  setColor(color: string): void {
    this.color = color;
  }

  /** 在第 x 列起展示灰字，占至多 cells 个单元格。只画放得下的部分（宽字符截在
      半个字上不画），登记的文本 = 实际画出的文本：没完整显示的候选与完整候选
      对不上，采纳判定据此拒绝。同内容同位置不重建（防闪烁，按画出的文本比）；
      首字就放不下不出。 */
  show(suffix: string, x: number, cells: number): void {
    const shown = clipToCells(suffix, cells);
    if (shown === "") {
      this.clear();
      return;
    }
    if (this.current === shown && this.column === x && this.decoration !== null) return;
    this.clear();
    try {
      const marker = this.term.registerMarker(0);
      if (!marker) return;
      const deco = this.term.registerDecoration({ marker, x, width: cells });
      if (!deco) {
        marker.dispose();
        return;
      }
      deco.onRender((el) => {
        if (this.decoration !== deco) return;
        this.isRendered = el.style.display !== "none";
        el.textContent = shown;
        el.classList.add(GHOST_CLASS); // 保留 xterm-decoration 的定位样式
        el.style.color = this.color;
        el.style.whiteSpace = "pre";
        el.style.pointerEvents = "none";
      });
      this.decoration = deco;
      this.marker = marker;
      this.current = shown;
      this.column = x;
    } catch {
      this.clear(); // 未 open 的终端（jsdom/竞态）→ 放弃渲染
    }
  }

  /** 移除灰字（销毁装饰与标记）。 */
  clear(): void {
    this.current = null;
    this.isRendered = false;
    try {
      this.decoration?.dispose();
      this.marker?.dispose();
    } catch {
      // 已 dispose 竞态（终端重装/alt buffer），忽略
    }
    this.decoration = null;
    this.marker = null;
  }
}

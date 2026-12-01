// Pane preferences are local to the browser, like the theme.
export const paneLayoutKey = "aidesk:layout";
export const listWidthLimits = {
  min: 200,
  fallback: 350,
  step: 16,
  bigStep: 64,
} as const;
// The conversation keeps at least this much room when both panes are visible.
export const conversationMinWidth = 360;
export interface PaneLayout {
  listWidth: number;
  listCollapsed: boolean;
  conversationCollapsed: boolean;
}
export const defaultPaneLayout: PaneLayout = {
  listWidth: listWidthLimits.fallback,
  listCollapsed: false,
  conversationCollapsed: false,
};
export function clampListWidth(value: number): number {
  if (!Number.isFinite(value)) return listWidthLimits.fallback;
  return Math.max(listWidthLimits.min, Math.round(value));
}
// What the browser stored; anything that is not of the expected form is ignored, field by field.
export function parsePaneLayout(raw: string | null): PaneLayout {
  if (!raw) return defaultPaneLayout;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return defaultPaneLayout;
  }
  if (typeof value !== "object" || value === null) return defaultPaneLayout;
  const { listWidth, listCollapsed, conversationCollapsed } = value as Record<string, unknown>;
  return {
    listWidth:
      typeof listWidth === "number" &&
      Number.isFinite(listWidth) &&
      listWidth >= listWidthLimits.min
        ? Math.round(listWidth)
        : defaultPaneLayout.listWidth,
    listCollapsed: listCollapsed === true,
    conversationCollapsed: listCollapsed !== true && conversationCollapsed === true,
  };
}
export function serializePaneLayout(layout: PaneLayout): string {
  return JSON.stringify(layout);
}
// CSS reads the width and which pane is hidden from the document root.
export function applyPaneLayout(root: HTMLElement, layout: PaneLayout): void {
  root.style.setProperty("--list-width", `${String(layout.listWidth)}px`);
  if (layout.listCollapsed) root.dataset.list = "collapsed";
  else delete root.dataset.list;
  if (layout.conversationCollapsed) root.dataset.conversation = "collapsed";
  else delete root.dataset.conversation;
}
// Runs before the first paint, like the script of the theme, so the page opens with the stored layout and does
// not jump after it was drawn. It repeats the checks of parsePaneLayout with the same limits.
export const paneLayoutScript = `try {
  var l = JSON.parse(localStorage.getItem(${JSON.stringify(paneLayoutKey)}) || "null");
  if (l && typeof l === "object") {
    var r = document.documentElement;
    if (Number.isFinite(l.listWidth) && l.listWidth >= ${String(listWidthLimits.min)}) {
      r.style.setProperty("--list-width", Math.round(l.listWidth) + "px");
    }
    if (l.listCollapsed === true) r.dataset.list = "collapsed";
    else if (l.conversationCollapsed === true) r.dataset.conversation = "collapsed";
  }
} catch (e) {}`;

// Use the same minimum space for CSS and for pointer and keyboard bounds.
export function paneWidthBounds(container: number) {
  return Math.max(listWidthLimits.min, Math.floor(container - conversationMinWidth));
}

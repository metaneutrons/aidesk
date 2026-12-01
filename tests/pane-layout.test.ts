import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  clampListWidth,
  defaultPaneLayout,
  listWidthLimits,
  paneLayoutKey,
  paneLayoutScript,
  paneWidthBounds,
  parsePaneLayout,
  serializePaneLayout,
} from "../src/domain/pane-layout";
describe("layout of the panes", () => {
  it("keeps the width of the list between its limits", () => {
    expect(clampListWidth(100)).toBe(listWidthLimits.min);
    expect(clampListWidth(4600)).toBe(4600);
    expect(clampListWidth(333.6)).toBe(334);
    expect(clampListWidth(Number.NaN)).toBe(listWidthLimits.fallback);
  });
  it("reads what the browser stored, field by field", () => {
    expect(parsePaneLayout(null)).toEqual(defaultPaneLayout);
    expect(parsePaneLayout("not json")).toEqual(defaultPaneLayout);
    expect(parsePaneLayout("42")).toEqual(defaultPaneLayout);
    expect(parsePaneLayout('{"listWidth":420,"listCollapsed":true}')).toEqual({
      listWidth: 420,
      listCollapsed: true,
      conversationCollapsed: false,
    });
    // A width outside the limits or of another type and a hidden list that is not `true` are ignored.
    expect(parsePaneLayout('{"listWidth":50,"listCollapsed":"yes"}')).toEqual(defaultPaneLayout);
    expect(parsePaneLayout('{"listWidth":"420"}')).toEqual(defaultPaneLayout);
    expect(parsePaneLayout('{"listWidth":420.4}').listWidth).toBe(420);
  });
  it("writes a layout that reads back the same", () => {
    const layout = { listWidth: 512, listCollapsed: false, conversationCollapsed: true };
    expect(parsePaneLayout(serializePaneLayout(layout))).toEqual(layout);
    expect(parsePaneLayout(serializePaneLayout({ ...layout, listCollapsed: true }))).toEqual({
      listWidth: 512,
      listCollapsed: true,
      conversationCollapsed: false,
    });
  });
  it("reserves room for the ticket while sizing the list", () => {
    expect(paneWidthBounds(1200)).toBe(840);
    expect(paneWidthBounds(280)).toBe(listWidthLimits.min);
    expect(paneWidthBounds(5000)).toBe(4640);
  });
  it("applies the stored layout before the first paint, with the same checks as the parser", () => {
    const run = (stored: string | null) => {
      const style = new Map<string, string>();
      const dataset: Record<string, string> = {};
      const root = {
        style: { setProperty: (name: string, value: string) => style.set(name, value) },
        dataset,
      };
      const storage = { getItem: (key: string) => (key === paneLayoutKey ? stored : null) };
      runInNewContext(paneLayoutScript, {
        localStorage: storage,
        document: { documentElement: root },
      });
      return {
        width: style.get("--list-width"),
        list: dataset.list,
        ...(dataset.conversation && { conversation: dataset.conversation }),
      };
    };
    expect(run('{"listWidth":480,"listCollapsed":true}')).toEqual({
      width: "480px",
      list: "collapsed",
    });
    expect(run('{"listWidth":480}')).toEqual({ width: "480px", list: undefined });
    expect(run('{"listWidth":480,"conversationCollapsed":true}')).toEqual({
      width: "480px",
      list: undefined,
      conversation: "collapsed",
    });
    expect(run('{"listWidth":50,"listCollapsed":"yes"}')).toEqual({
      width: undefined,
      list: undefined,
    });
    expect(run("not json")).toEqual({ width: undefined, list: undefined });
    expect(run(null)).toEqual({ width: undefined, list: undefined });
  });
});

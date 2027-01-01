import { expect } from "bun:test";
import { Renderable, SelectRenderable } from "@opentui/core";
import { TabsTabRenderable } from "@tuiparts/core/tabs";
import type { testRender } from "@opentui/solid";
import type { MainPage } from "../src/types";

type Setup = Awaited<ReturnType<typeof testRender>>;

/** Operability is what a real user's press depends on: the control must be
 *  mounted, painted with a nonzero box inside the viewport, and the hit test at
 *  its press point must resolve to the control itself or one of its children.
 *  Existence alone is never operability — the tree gains nodes before the
 *  first native layout solve gives them a frame. */
export function operableControl(
  setup: Setup,
  target: Renderable | undefined,
): target is Renderable {
  return (
    !!target &&
    !target.isDestroyed &&
    !!target.parent &&
    target.visible &&
    target.width > 0 &&
    target.height > 0 &&
    target.screenX >= 0 &&
    target.screenX + target.width <= setup.renderer.width
  );
}

/** The press point is only meaningful when the hit test reaches the control. */
export function hitMatchesControl(setup: Setup, target: Renderable): boolean {
  const hit = setup.renderer.hitTest(target.screenX + 1, target.screenY);
  let node: Renderable | null = Renderable.renderablesByNumber.get(hit) ?? null;
  while (node) {
    if (node === target) return true;
    node = node.parent;
  }
  return false;
}

export function readyControl(setup: Setup, target: Renderable | undefined): target is Renderable {
  return operableControl(setup, target) && hitMatchesControl(setup, target);
}

/** Click a control once its painted hit target is live. The harness waitFor
 *  stops at the first idle renderer, which is exactly the earliest frames
 *  before the mount effect has settled, so readiness is pumped frame by frame:
 *  renderOnce drives even an idle renderer forward, and the conditions are the
 *  same ones the press depends on, never a fixed delay. */
export async function clickOperable(setup: Setup, id: string): Promise<void> {
  const control = () => setup.renderer.root.findDescendantById(id);
  let target = control();
  for (let pass = 0; pass < 60 && !readyControl(setup, target); pass++) {
    await setup.renderOnce();
    target = control();
  }
  // Narrowing must hold on a const: the loop's mutable target cannot narrow
  // because it is captured by the closure above.
  const resolved = target;
  const ready = readyControl(setup, resolved);
  expect(ready, `control ${id} never became operable`).toBe(true);
  if (!ready) throw new Error(`control ${id} never became operable`);
  await setup.mockMouse.click(resolved.screenX + 1, resolved.screenY);
  await setup.flush();
}

async function parsedEnter(setup: Setup) {
  await new Promise<void>((resolve) => {
    const listener = (event: { readonly name: string }) => {
      if (event.name !== "enter" && event.name !== "return") return;
      setup.renderer.keyInput.off("keypress", listener);
      resolve();
    };
    setup.renderer.keyInput.prependListener("keypress", listener);
    setup.mockInput.pressEnter();
  });
  await setup.renderOnce();
}

/** Navigate through the mounted, visible main-page control at the current width. */
export async function openMainPage(setup: Setup, page: MainPage): Promise<void> {
  // OpenTUI 0.9 lays out in native frame steps: tree membership precedes the
  // first solve, so existence is never operability. A real user can only act
  // once frames have painted the control, and the mount effect moves the wide
  // shell from the narrow chooser onto the tab strip one frame after the first
  // paint. The harness waitFor stops at the first idle renderer, which is
  // exactly those earliest frames, so readiness is pumped here frame by frame:
  // renderOnce drives even an idle renderer forward, and the conditions are
  // the same ones the press depends on, never a fixed delay.
  const tab = (targetPage: MainPage) => {
    const found = setup.renderer.root.findDescendantById(`shell-section-tab-${targetPage}`);
    return found instanceof TabsTabRenderable && !found.isDestroyed && found.parent
      ? found
      : undefined;
  };
  const wide = setup.renderer.width >= 100;
  const control = () =>
    wide ? tab(page) : setup.renderer.root.findDescendantById("shell-pages-select");
  let target = control();
  for (let pass = 0; pass < 60 && !readyControl(setup, target); pass++) {
    await setup.renderOnce();
    target = control();
  }
  expect(readyControl(setup, target), `main page control for ${page} never became operable`).toBe(
    true,
  );
  const chooser = setup.renderer.root.findDescendantById("shell-pages-select");
  if (!wide && chooser) {
    expect(chooser.visible && !chooser.isDestroyed && !!chooser.parent).toBe(true);
    expect(chooser.width).toBeGreaterThan(0);
    expect(chooser.height).toBeGreaterThan(0);
    expect(chooser.screenX).toBeGreaterThanOrEqual(0);
    expect(chooser.screenX + chooser.width).toBeLessThanOrEqual(setup.renderer.width);
    await setup.mockMouse.click(chooser.screenX + 1, chooser.screenY);
    await setup.flush();
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "shell-pages-choices",
    );
    const choices = setup.renderer.currentFocusedRenderable;
    expect(choices).toBeInstanceOf(SelectRenderable);
    const list = choices as SelectRenderable;
    const index = list.options.findIndex((option) => option.value === page);
    expect(index).toBeGreaterThanOrEqual(0);
    for (let current = list.getSelectedIndex(); current !== index;) {
      const direction = current < index ? "down" : "up";
      setup.mockInput.pressArrow(direction);
      current += direction === "down" ? 1 : -1;
      await setup.waitFor(() => list.getSelectedIndex() === current);
    }
    await parsedEnter(setup);
    await setup.waitFor(() => !setup.renderer.root.findDescendantById("shell-pages-choices"));
    return;
  }
  // Wide shell: the page chooser becomes a roving tab strip. The pointer
  // journey presses the destination tab once its painted hit target is live,
  // which is what the readiness pump above establishes.
  const pressed = tab(page);
  expect(pressed).toBeDefined();
  expect(pressed!.visible && !pressed!.isDestroyed && !!pressed!.parent).toBe(true);
  expect(pressed!.width).toBeGreaterThan(0);
  expect(pressed!.height).toBeGreaterThan(0);
  expect(pressed!.screenX).toBeGreaterThanOrEqual(0);
  expect(pressed!.screenX + pressed!.width).toBeLessThanOrEqual(setup.renderer.width);
  await setup.mockMouse.click(pressed!.screenX + 1, pressed!.screenY);
  await setup.flush();
  // The press selects through the controlled store: the destination tab only
  // reports selected after selectMainPage has actually run. A press that hit
  // stale paint or a still-unavailable collection fails here instead of
  // navigating silently to nowhere.
  for (let pass = 0; pass < 30 && tab(page)?.getState().selected !== true; pass++)
    await setup.renderOnce();
  expect(
    tab(page)?.getState().selected,
    `main page ${page} was not selected after pressing its tab\n${setup.captureCharFrame()}`,
  ).toBe(true);
}

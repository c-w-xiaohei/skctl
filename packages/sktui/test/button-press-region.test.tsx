/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { ButtonRenderable } from "@tuiparts/core/button";
import { Button } from "../src/ui/button";

// Press cancellation owns the button's hit region, not any single child leaf:
// OpenTUI emits hover `out` per leaf, so pointer motion between a composite
// button's children must not cancel the press, while a genuine exit still
// does. These journeys use real terminal input bytes: the events a user's
// finger produces, entering through stdin exactly as xterm sends them; no
// renderable internals are driven synthetically.

/** SGR mouse report, one-based cell coordinates, exactly the bytes xterm
 *  emits under mode 1006: CSI < code ; x ; y followed by M for press/motion
 *  or m for release. Motion is written at the byte level; press and release
 *  still go through mockMouse. */
function emitSgrMouse(
  setup: { renderer: { stdin: { emit: (event: string, data: Buffer) => void } } },
  code: number,
  x: number,
  y: number,
  finalByte: "M" | "m",
) {
  setup.renderer.stdin.emit("data", Buffer.from(`\x1B[<${code};${x + 1};${y + 1}${finalByte}`));
}

/** Pointer motion with the left button held: motion bit 32 set, button 0,
 *  final byte M — the exact sequence a terminal emits for a left drag. */
function emitLeftDrag(
  setup: { renderer: { stdin: { emit: (event: string, data: Buffer) => void } } },
  x: number,
  y: number,
) {
  emitSgrMouse(setup, 32, x, y, "M");
}

/** Plain pointer motion with no button held: motion bit 32 plus code 3,
 *  final byte M — the sequence a terminal emits as the user moves the mouse. */
function emitPointerMove(
  setup: { renderer: { stdin: { emit: (event: string, data: Buffer) => void } } },
  x: number,
  y: number,
) {
  emitSgrMouse(setup, 35, x, y, "M");
}

async function mountButton() {
  let presses = 0;
  const setup = await testRender(
    () => (
      <box width={60} height={10}>
        <Button id="press-target" label="Apply" onPress={() => presses++} />
      </box>
    ),
    { width: 60, height: 10 },
  );
  for (let pass = 0; pass < 60; pass++) {
    const found = setup.renderer.root.findDescendantById("press-target");
    if (found instanceof ButtonRenderable && found.width > 0 && !found.isDestroyed) {
      await setup.flush();
      return { setup, button: found, presses: () => presses };
    }
    await setup.renderOnce();
  }
  throw new Error("press-target never became visible");
}

test("a press sliding across the button's own children still presses on release", async () => {
  const { setup, button, presses } = await mountButton();
  try {
    // Marker cell at the leading edge, label cell deeper inside: both belong
    // to the same button subtree, so the out/over leaf transition between
    // them is interior motion.
    const markerX = button.screenX;
    const labelX = button.screenX + button.width - 2;
    const y = button.screenY;
    emitPointerMove(setup, markerX, y);
    await setup.mockMouse.pressDown(markerX, y);
    emitLeftDrag(setup, labelX, y);
    await setup.flush();
    expect(button.getState().pressed).toBe(true);
    await setup.mockMouse.release(labelX, y);
    await setup.flush();
    expect(presses()).toBe(1);
  } finally {
    setup.renderer.destroy();
  }
});

test("a press leaving the button's hit region before release is cancelled", async () => {
  const { setup, button, presses } = await mountButton();
  try {
    const y = button.screenY;
    emitPointerMove(setup, button.screenX + 1, y);
    await setup.mockMouse.pressDown(button.screenX + 1, y);
    await setup.flush();
    expect(button.getState().pressed).toBe(true);
    // One row below the single-row button is outside its hit region entirely.
    emitLeftDrag(setup, button.screenX + 1, y + 2);
    await setup.flush();
    expect(button.getState().pressed).toBe(false);
    await setup.mockMouse.release(button.screenX + 1, y + 2);
    await setup.flush();
    expect(presses()).toBe(0);
  } finally {
    setup.renderer.destroy();
  }
});

test("a cancelled press is not rearmed by re-entering the button before release", async () => {
  const { setup, button, presses } = await mountButton();
  try {
    const y = button.screenY;
    emitPointerMove(setup, button.screenX + 1, y);
    await setup.mockMouse.pressDown(button.screenX + 1, y);
    emitLeftDrag(setup, button.screenX + 1, y + 2);
    await setup.flush();
    expect(button.getState().pressed).toBe(false);
    emitLeftDrag(setup, button.screenX + 1, y);
    await setup.flush();
    expect(button.getState().pressed).toBe(false);
    await setup.mockMouse.release(button.screenX + 1, y);
    await setup.flush();
    expect(presses()).toBe(0);
  } finally {
    setup.renderer.destroy();
  }
});

test("a plain click with no pointer motion presses exactly once and focuses the button", async () => {
  const { setup, button, presses } = await mountButton();
  try {
    emitPointerMove(setup, button.screenX + 1, button.screenY);
    await setup.mockMouse.click(button.screenX + 1, button.screenY);
    await setup.flush();
    expect(presses()).toBe(1);
    // A real activation owns focus afterwards: Pressable.focus() on release
    // is part of the same contract the press depends on.
    expect(setup.renderer.currentFocusedRenderable).toBe(button);
    expect(button.getState().focused).toBe(true);
  } finally {
    setup.renderer.destroy();
  }
});

import { expect, test } from "bun:test";
import { SelectRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import type { WorkspaceView } from "@skctl/core";
import { App } from "../src/app";
import { createConfigState } from "../src/config/state";
import { directOwner, directSourceCore, workspaceProjection } from "./direct-source.fixture";
import { testCoreRuntime } from "./test-core-runtime";

type Setup = Awaited<ReturnType<typeof testRender>>;

function focusSnapshot(setup: Setup) {
  return `focus=${setup.renderer.currentFocusedRenderable?.id ?? "none"}\n${setup.captureCharFrame()}`;
}

async function expectFocus(setup: Setup, id: string, source: string) {
  try {
    await setup.waitFor(() => {
      const focused = setup.renderer.currentFocusedRenderable;
      return focused?.id === id && !focused.isDestroyed && !!focused.parent;
    });
  } catch (error) {
    throw new Error(`${source}: expected focus ${id}; ${focusSnapshot(setup)}`, { cause: error });
  }
}

function projection(): WorkspaceView {
  const base = workspaceProjection({ includeContribution: false });
  const owner = { ...directOwner, pointer: "/agents/opencode" };
  return {
    ...base,
    configs: base.configs.map((config) =>
      config.level !== "project"
        ? config
        : {
            ...config,
            direct: {
              ...config.direct,
              collections: [
                { id: "team", owner: { ...directOwner, pointer: "/collections/team" } },
              ],
              configSources: [
                {
                  id: "shared",
                  owner: { ...directOwner, pointer: "/configSources/shared" },
                  binding: {
                    kind: "github",
                    origin: "https://github.com/acme/config",
                    root: ".",
                    ref: "main",
                  },
                  adoption: { status: "adopted", commit: "a".repeat(40) },
                  contributed: { sources: [base.effective.sources[0]!], collections: [] },
                },
              ],
              integrations: [{ kind: "opencode", owner }],
            },
          },
    ),
    effective: {
      ...base.effective,
      agent: {
        status: "available",
        integration: [owner],
        use: [],
        reasons: [],
        catalog: ["team/alpha", "team/beta"].map((selector) => ({
          selector,
          name: selector,
          description: "Read-only catalog entry",
          aliases: [],
        })),
      },
    },
  };
}

async function press(setup: Setup, key: string) {
  const parsed = new Promise<void>((resolve) => {
    const listener = (event: { readonly name: string }) => {
      const expected =
        key === "ENTER"
          ? ["enter", "return"]
          : key === "ESCAPE"
            ? ["escape", "esc"]
            : [key.replace("ARROW_", "").toLowerCase()];
      if (!expected.includes(event.name)) return;
      setup.renderer.keyInput.off("keypress", listener);
      resolve();
    };
    setup.renderer.keyInput.prependListener("keypress", listener);
  });
  if (key.startsWith("ARROW_"))
    setup.mockInput.pressArrow(key.slice(6).toLowerCase() as "up" | "down" | "left" | "right");
  else if (key === "ENTER") setup.mockInput.pressEnter();
  else setup.mockInput.pressKey(key);
  await parsed;
  await new Promise<void>((resolve) => setImmediate(resolve));
  await setup.renderOnce();
}

// Navigate the production shell from its real mounted startup focus. No focus(),
// focusLive(), injected route frame, or direct page-state transitions are used.
async function openProject(setup: Setup) {
  try {
    await setup.waitFor(() => !!setup.renderer.currentFocusedRenderable);
  } catch (error) {
    throw new Error(`openProject startup: no focused renderable; ${focusSnapshot(setup)}`, {
      cause: error,
    });
  }
  const mainControl =
    setup.renderer.width < 100 ? "shell-pages-select" : "shell-section-tab-skills";
  for (
    let step = 0;
    step < 12 && setup.renderer.currentFocusedRenderable?.id !== mainControl;
    step++
  )
    await press(setup, "TAB");
  await expectFocus(setup, mainControl, "openProject page navigation");
  if (setup.renderer.width < 100) {
    await press(setup, "ENTER");
    await expectFocus(setup, "shell-pages-choices", "openProject Pages chooser");
    for (let step = 0; step < 5; step++) await press(setup, "ARROW_DOWN");
    await press(setup, "ENTER");
  } else for (let step = 0; step < 5; step++) await press(setup, "ARROW_RIGHT");
  for (
    let step = 0;
    step < 12 && setup.renderer.currentFocusedRenderable?.id !== "shell-scope-select";
    step++
  ) {
    await press(setup, "TAB");
  }
  await expectFocus(setup, "shell-scope-select", "openProject after startup Tabs");
  await press(setup, "ENTER");
  await expectFocus(setup, "scope-choices", "openProject Scope popup");
  const choices = setup.renderer.currentFocusedRenderable as SelectRenderable;
  expect(choices.getSelectedOption()?.value).toBe("global");
  for (const destination of ["project"]) {
    await press(setup, "ARROW_DOWN");
    await expectFocus(setup, "scope-choices", `openProject draft ${destination}`);
    expect(choices.getSelectedOption()?.value).toBe(destination);
  }
  await press(setup, "ENTER");
  await expectFocus(setup, "shell-scope-select", "openProject committed Project scope");
  for (
    let step = 0;
    step < 12 && setup.renderer.currentFocusedRenderable?.id !== "settings-categories";
    step++
  )
    await press(setup, "TAB");
  await expectFocus(setup, "settings-categories", "openProject categories");
  await press(setup, "ENTER");
  await expectFocus(setup, "config-source-browser", "openProject after Enter on Sources");
  expect(setup.renderer.currentFocusedRenderable!.height).toBeGreaterThan(0);
}

async function openSection(setup: Setup, index: number) {
  if (!setup.renderer.root.findDescendantById("settings-categories")) {
    await press(setup, "ESCAPE");
  }
  for (
    let step = 0;
    step < 12 && setup.renderer.currentFocusedRenderable?.id !== "settings-categories";
    step++
  )
    await press(setup, "TAB");
  await expectFocus(setup, "settings-categories", `openSection(${index}) subsection navigation`);
  const list = setup.renderer.currentFocusedRenderable as SelectRenderable;
  while (list.getSelectedIndex() !== index)
    await press(setup, list.getSelectedIndex() < index ? "ARROW_DOWN" : "ARROW_UP");
  await press(setup, "ENTER");
}

for (const width of [120, 80, 60]) {
  test(`RENDER Config Source and Collection Enter focus existing actions at ${width} columns`, async () => {
    const setup = await testRender(
      () => <App {...testCoreRuntime()} core={directSourceCore(projection())} exit={() => {}} />,
      { width, height: 30 },
    );
    try {
      await openProject(setup);
      const sourceBrowser = setup.renderer.currentFocusedRenderable as SelectRenderable;
      const source = sourceBrowser.options[sourceBrowser.getSelectedIndex()]?.value;
      await press(setup, "ENTER");
      expect(setup.renderer.currentFocusedRenderable?.id).toBe("config-command-check-updates");
      expect(setup.captureCharFrame()).toContain(source!);
      await press(setup, "ARROW_DOWN");
      await expectFocus(setup, "config-command-add-skills", "next Source action");
      await press(setup, "ARROW_UP");
      expect(setup.renderer.currentFocusedRenderable?.id).toBe("config-command-check-updates");
      await press(setup, "ESCAPE");
      await expectFocus(
        setup,
        width < 100 ? "config-source-browser" : "settings-categories",
        "source Back",
      );
      await openSection(setup, 2);
      await expectFocus(setup, "config-collection-browser", "collections section Enter");
      expect(setup.renderer.currentFocusedRenderable!.height).toBeGreaterThan(0);
      await press(setup, "ENTER");
      expect(setup.renderer.currentFocusedRenderable?.id).toBe("config-command-set-collection-use");
      expect(setup.captureCharFrame()).toContain("team");
    } finally {
      setup.renderer.destroy();
    }
  });
}

test("RENDER integrations opens host selection and preserves selected host entries through inspection", async () => {
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(projection())}
        integrations={{
          inspect: async (target) => ({
            target,
            recommended: "codex-hooks",
            selectionReason: "Host files",
            cli: "/bin/skctl",
            revision: "1",
            candidates: [],
            diagnostics: [],
            nextSteps: [],
            entries: ["/project/.codex/hooks.json", "/project/.codex/config.toml"].map((file) => ({
              file,
              mechanism: "codex-hooks",
              status: "current",
              inherited: false,
              selected: "unknown",
            })),
          }),
          connect: async () => {
            throw new Error("Inspection must not connect");
          },
          disconnect: async () => {
            throw new Error("Inspection must not disconnect");
          },
        }}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openProject(setup);
    for (
      let step = 0;
      step < 12 && setup.renderer.currentFocusedRenderable?.id !== "shell-section-tab-settings";
      step++
    )
      await press(setup, "TAB");
    await expectFocus(setup, "shell-section-tab-settings", "Agent page navigation");
    await press(setup, "ARROW_LEFT");
    for (
      let step = 0;
      step < 12 && setup.renderer.currentFocusedRenderable?.id !== "agent-view-tab-catalog";
      step++
    )
      await press(setup, "TAB");
    await expectFocus(setup, "agent-view-tab-catalog", "Agent view navigation");
    await press(setup, "ARROW_RIGHT");
    await press(setup, "ARROW_RIGHT");
    await press(setup, "ENTER");
    await expectFocus(setup, "integration-hosts", "integrations section Enter");
    await press(setup, "TAB");
    await expectFocus(setup, "integration-connect", "host Tab");
    await press(setup, "TAB");
    await expectFocus(setup, "integration-entries", "actions Tab");
    await press(setup, "ARROW_DOWN");
    expect(
      (setup.renderer.currentFocusedRenderable as SelectRenderable).getSelectedOption()?.value,
    ).toBe("/project/.codex/config.toml");
    setup.mockInput.pressTab({ shift: true });
    await setup.flush();
    await press(setup, "ARROW_RIGHT");
    await press(setup, "ARROW_RIGHT");
    await expectFocus(setup, "integration-more", "More actions");
    await press(setup, "ENTER");
    await expectFocus(setup, "integration-more-integration.refresh", "Inspect action");
    await press(setup, "ENTER");
    await press(setup, "TAB");
    await expectFocus(setup, "integration-entries", "return to entries");
    expect(
      (setup.renderer.currentFocusedRenderable as SelectRenderable).getSelectedOption()?.value,
    ).toBe("/project/.codex/config.toml");
  } finally {
    setup.renderer.destroy();
  }
});

test("RENDER Config Source exposes one update entrance and Tab reaches contributions", async () => {
  const setup = await testRender(
    () => <App {...testCoreRuntime()} core={directSourceCore(projection())} exit={() => {}} />,
    { width: 80, height: 30 },
  );
  try {
    await openProject(setup);
    await openSection(setup, 1);
    await expectFocus(setup, "config-config-source-browser", "config sources section Enter");
    await press(setup, "ENTER");
    await expectFocus(setup, "config-command-config-observe", "config source Enter");
    expect(!!setup.renderer.root.findDescendantById("config-command-config-adopt")).toBe(false);
    expect(setup.captureCharFrame()).toContain("Review update");
    for (
      let step = 0;
      step < 10 && setup.renderer.currentFocusedRenderable?.id !== "config-source-contributions";
      step++
    )
      await press(setup, "TAB");
    await expectFocus(setup, "config-source-contributions", "config source contributions");
    expect((setup.renderer.currentFocusedRenderable as SelectRenderable).options).toHaveLength(1);
    await press(setup, "ESCAPE");
    await expectFocus(setup, "config-config-source-browser", "contributions Escape");
  } finally {
    setup.renderer.destroy();
  }
});

test("Config Source selection survives switching to host integrations and back", () => {
  const state = createConfigState();
  state.land("project", "config-sources", "/configSources/team");
  state.openConfigSourceInspector("project");
  state.selectSection("project", "integrations");
  expect(state.configSourceSurface("project")).toBe("list");
  state.selectSection("project", "config-sources");
  expect(state.selection("project")).toBe("/configSources/team");
});

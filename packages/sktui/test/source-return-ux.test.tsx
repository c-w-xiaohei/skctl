import { expect, test } from "bun:test";
import { SelectRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { Effect } from "effect";
import { App } from "../src/app";
import { openMainPage } from "./main-page-controls";
import { selectScrollOffset } from "../src/select-scroll";
import { directSourceCore, workspaceProjection } from "./direct-source.fixture";
import { testCoreRuntime } from "./test-core-runtime";
import { focusLive, parsedEnter, parsedEscape } from "./reader-test-controls";
test("RENDER empty Source details return restores the selected Source and list viewport", async () => {
  const projection = workspaceProjection();
  const sources = Array.from({ length: 18 }, (_, index) => ({
    ...projection.effective.sources[0]!,
    id: `source-${index}`,
  }));
  const acquisitions: string[] = [];
  const mutations: string[] = [];
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(
          {
            ...projection,
            effective: { ...projection.effective, sources },
          },
          {
            discoverSkills: ({ source }) =>
              Effect.suspend(() => {
                acquisitions.push(source);
                return Effect.die(new Error("Source navigation must not discover Skills"));
              }),
            installSkills: ({ source }) =>
              Effect.suspend(() => {
                mutations.push(`install:${source}`);
                return Effect.die(new Error("Source navigation must not install Skills"));
              }),
            updateSkills: ({ source }) =>
              Effect.suspend(() => {
                mutations.push(`update:${source}`);
                return Effect.die(new Error("Source navigation must not update Skills"));
              }),
          },
        )}
        exit={() => {}}
      />
    ),
    { width: 80, height: 16 },
  );
  try {
    await openMainPage(setup, "sources");
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-browser"));
    const browser = (await focusLive(setup, "source-browser")) as SelectRenderable;
    for (let index = 1; index < 18; index++) {
      setup.mockInput.pressArrow("down");
      await setup.waitFor(() => browser.getSelectedIndex() === index);
    }
    expect(browser.getSelectedOption()?.value).toBe("source-17");
    const savedOffset = selectScrollOffset(browser);
    expect(savedOffset).toBeGreaterThan(0);
    await parsedEnter(setup);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-view-tab-settings"));
    expect(setup.renderer.root.findDescendantById("source-updates-browser")).toBeUndefined();
    await focusLive(setup, "source-view-tab-settings");
    await parsedEnter(setup);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-metadata"));
    await setup.waitForFrame((frame) => frame.includes("source-17"));
    await parsedEscape(setup);
    await setup.waitFor(() => {
      const returned = setup.renderer.root.findDescendantById("source-browser");
      return (
        returned instanceof SelectRenderable && returned.getSelectedOption()?.value === "source-17"
      );
    });
    const returned = setup.renderer.root.findDescendantById("source-browser") as SelectRenderable;
    expect(returned).not.toBe(browser);
    expect(returned.getSelectedOption()?.value).toBe("source-17");
    expect(selectScrollOffset(returned)).toBe(savedOffset);
    expect(setup.renderer.currentFocusedRenderable === returned).toBe(true);
    expect(acquisitions).toEqual([]);
    expect(mutations).toEqual([]);
  } finally {
    setup.renderer.destroy();
  }
});

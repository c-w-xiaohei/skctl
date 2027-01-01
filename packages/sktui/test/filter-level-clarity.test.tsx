import { expect, test } from "bun:test";
import { testCoreRuntime } from "./test-core-runtime";
import { InputRenderable, SelectRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { directSourceCore } from "./direct-source.fixture";
import { readerProjection } from "./installed-reader.fixture";
import { openAllInstalledSkills, parsedEnter, parsedEscape } from "./reader-test-controls";

test("filter edits a category and its values in one visible popup", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(readerProjection())} exit={() => {}} />
    ),
    { width: 100, height: 30 },
  );
  try {
    await openAllInstalledSkills(setup);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("open-skills-filter"));
    const trigger = setup.renderer.root.findDescendantById("open-skills-filter")!;
    await setup.mockMouse.click(trigger.screenX + 1, trigger.screenY);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("skills-filter-dimensions"));
    await setup.renderOnce();

    const category = setup.renderer.root.findDescendantById(
      "skills-filter-dimensions",
    ) as SelectRenderable;
    const values = setup.renderer.root.findDescendantById(
      "skills-filter-values",
    ) as SelectRenderable;
    expect(category).toBeDefined();
    expect(values).toBeDefined();
    expect(setup.renderer.currentFocusedRenderable === category).toBe(true);
    expect(category.getSelectedOption()?.value).toBe("Collection");
    expect(await setup.waitForFrame((frame) => frame.includes("2 results"))).toContain("2 results");

    const sourceIndex = category.options.findIndex((option) => option.value === "Source");
    const direction = sourceIndex >= category.getSelectedIndex() ? "down" : "up";
    for (let index = category.getSelectedIndex(); index !== sourceIndex;) {
      setup.mockInput.pressArrow(direction);
      index += direction === "down" ? 1 : -1;
      await setup.waitFor(() => category.getSelectedIndex() === index);
    }
    await parsedEnter(setup);
    await setup.waitForFrame((frame) => frame.includes("Search Sources"));
    expect(setup.renderer.root.findDescendantById("skills-filter-values") === values).toBe(true);
    expect(
      (setup.renderer.root.findDescendantById("skills-filter-search") as InputRenderable)
        .placeholder,
    ).toBe("Search Sources…");

    const source = values.options.find((option) => option.value === "team-main");
    expect(source).toBeDefined();
    const sourceRow = values.options.findIndex((option) => option.value === "team-main");
    const target = setup.renderer.root.findDescendantById(
      "skills-filter-values",
    ) as SelectRenderable;
    await setup.mockMouse.click(target.screenX + 1, target.screenY + sourceRow);
    await setup.renderOnce();
    expect(setup.renderer.root.findDescendantById("skills-filter-overlay")).toBeDefined();
    expect(await setup.waitForFrame((frame) => frame.includes("2 results"))).toContain("2 results");

    await parsedEscape(setup);
    await setup.waitFor(() => !setup.renderer.root.findDescendantById("skills-filter-overlay"));
    const currentTrigger = setup.renderer.root.findDescendantById("open-skills-filter")!;
    await setup.mockMouse.click(currentTrigger.screenX + 1, currentTrigger.screenY);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("skills-filter-values"));
    const reopened = setup.renderer.root.findDescendantById(
      "skills-filter-dimensions",
    ) as SelectRenderable;
    // Coordinates are valid only once the reopened popup is painted;
    // clicking with pre-layout positions left the category on Collection
    // (observed) and the Source values never appeared.
    await setup.waitForFrame((frame) => frame.includes("Search Collections"));
    const reopenedSourceRow = reopened.options.findIndex((option) => option.value === "Source");
    expect(reopenedSourceRow).toBeGreaterThanOrEqual(0);
    await setup.mockMouse.click(reopened.screenX + 1, reopened.screenY + reopenedSourceRow);
    await setup.waitFor(() => reopened.getSelectedOption()?.value === "Source");
    await setup.waitForFrame((frame) => frame.includes("Search Sources"));
    expect(
      (
        setup.renderer.root.findDescendantById("skills-filter-values") as SelectRenderable
      ).options.find((option) => option.value === "team-main")?.name,
    ).toContain("✓");
  } finally {
    setup.renderer.destroy();
  }
});

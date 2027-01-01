import { expect, test } from "bun:test";
import { ScrollBoxRenderable, SelectRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { Effect } from "effect";
import { App } from "../src/app";
import { testCoreRuntime } from "./test-core-runtime";
import { directSourceCore } from "./direct-source.fixture";
import { readerProjection, sourceFilteredReaderProjection } from "./installed-reader.fixture";
import { openMainPage } from "./main-page-controls";
import {
  enterReaderDetailsRelationship,
  focusLive,
  openAllInstalledSkills,
  openInstallation,
  parsedEnter,
  parsedEscape,
  waitForReaderBody,
} from "./reader-test-controls";
async function openSourceDetails(setup: Awaited<ReturnType<typeof testRender>>) {
  await openAllInstalledSkills(setup);
  await parsedEnter(setup);
  await openInstallation(setup);
  await enterReaderDetailsRelationship(setup, "source");
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-details-pane"));
  await setup.flush();
}
test("All Skills selection keeps a persistent Reader, loads its exact address, and has no Inspector step", async () => {
  for (const viewport of [
    { width: 120, height: 40 },
    { width: 80, height: 16 },
    { width: 43, height: 30 },
  ]) {
    const reads: string[] = [];
    const setup = await testRender(
      () => (
        <App
          {...testCoreRuntime()}
          core={directSourceCore(readerProjection(), {
            loadInstalledSkill: ({ address }) =>
              Effect.suspend(() => {
                reads.push(`${address.source}/${address.path}`);
                return Effect.succeed({
                  address,
                  name: address.path,
                  description: "Loaded from the selected address",
                  rawText: `Body ${address.path}`,
                  markdownText: `# ${address.path}\n\nBody ${address.path}`,
                });
              }),
          })}
          exit={() => {}}
        />
      ),
      viewport,
    );
    try {
      const browser = await openAllInstalledSkills(setup);
      await waitForReaderBody(setup, "Body guide", viewport.width >= 100);
      expect(setup.renderer.root.findDescendantById("skill-inspector")).toBeUndefined();
      expect(setup.renderer.root.findDescendantById("reader-scrollbox")).toBeDefined();
      expect(reads).toEqual(["team-main/guide"]);
      await parsedEnter(setup);
      await waitForReaderBody(setup, "Body guide");
      expect(setup.renderer.currentFocusedRenderable?.id).toBe("reader-scrollbox");
      await parsedEscape(setup);
      expect(setup.renderer.currentFocusedRenderable?.id).toBe("installed-skill-browser");
      await focusLive(setup, "installed-skill-browser");
      setup.mockInput.pressArrow("down");
      await setup.waitFor(
        () => browser.getSelectedOption()?.value === JSON.stringify(["team-main", "reference"]),
      );
      await waitForReaderBody(setup, "Body reference", viewport.width >= 100);
      expect(reads).toEqual(["team-main/guide", "team-main/reference"]);
      expect(setup.renderer.root.findDescendantById("skill-inspector")).toBeUndefined();
    } finally {
      setup.renderer.destroy();
    }
  }
});
test("Installation details disclose the exact address and keep update commands reachable", async () => {
  const base = readerProjection();
  const projection = {
    ...base,
    installedSkills: [
      {
        ...base.installedSkills[0]!,
        description: Array.from(
          { length: 80 },
          (_, index) => `Long detail line ${index + 1}.`,
        ).join(" "),
      },
    ],
  };
  const setup = await testRender(
    () => <App {...testCoreRuntime()} core={directSourceCore(projection)} exit={() => {}} />,
    { width: 80, height: 16 },
  );
  try {
    await openAllInstalledSkills(setup);
    expect(setup.captureCharFrame()).not.toContain("team-main/guide");
    await parsedEnter(setup);
    await openInstallation(setup);
    const details = setup.renderer.root.findDescendantById("reader-details") as ScrollBoxRenderable;
    expect(!!details).toBe(true);
    await setup.waitForFrame(
      (frame) => frame.includes("Source: team-main") && frame.includes("Path: guide"),
    );
    expect(
      setup.renderer.root.findDescendantById("reader-action-skill-check-updates"),
    ).toBeDefined();
    expect(details.viewport.height).toBeGreaterThan(0);
  } finally {
    setup.renderer.destroy();
  }
});
test("compact Skills defaults to installed inventory and Agent catalog remains separately reachable", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(readerProjection())} exit={() => {}} />
    ),
    { width: 80, height: 16 },
  );
  try {
    await openAllInstalledSkills(setup);
    expect(setup.renderer.root.findDescendantById("installed-skill-browser")).toBeDefined();
    await openMainPage(setup, "agent");
    await setup.waitForFrame((frame) => frame.includes("Organize Skills into a Collection"));
  } finally {
    setup.renderer.destroy();
  }
});
test("Source details disclose management actions and provenance only on request", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(readerProjection())} exit={() => {}} />
    ),
    { width: 80, height: 24 },
  );
  try {
    await openSourceDetails(setup);
    const initial = setup.captureCharFrame();
    expect(initial).toContain("Installed");
    expect(initial).toContain("Check updates");
    expect(initial).not.toContain("Tracked ref");
    expect(initial).not.toContain("Remove Source declaration");
    await focusLive(setup, "source-view-tab-settings");
    await parsedEnter(setup);
    await setup.waitForFrame((frame) => frame.includes("Tracked ref"));
    await focusLive(setup, "workspace-action-remove-source");
    await setup.waitForFrame((frame) => frame.includes("Remove Source declaration"));
  } finally {
    setup.renderer.destroy();
  }
});
test("Source action/detail disclosures return to the originating Skill relationship", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(readerProjection())} exit={() => {}} />
    ),
    { width: 43, height: 30 },
  );
  try {
    await openSourceDetails(setup);
    for (const id of ["source-view-tab-settings", "source-view-tab-installed"]) {
      await focusLive(setup, id);
      await parsedEnter(setup);
    }
    await parsedEscape(setup);
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "reader-more");
    await openInstallation(setup);
    await setup.waitForFrame(
      (frame) => frame.includes("Source: team-main") && frame.includes("Path: guide"),
    );
  } finally {
    setup.renderer.destroy();
  }
});
test("Source installed-Skills handoff keeps its source filter and Back returns to that source", async () => {
  const projection = sourceFilteredReaderProjection();
  const setup = await testRender(
    () => <App {...testCoreRuntime()} core={directSourceCore(projection)} exit={() => {}} />,
    { width: 80, height: 24 },
  );
  try {
    await openSourceDetails(setup);
    await focusLive(setup, "shell-more-actions");
    await parsedEnter(setup);
    const choices = (await focusLive(setup, "palette-choices")) as SelectRenderable;
    const index = choices.options.findIndex(
      (option) => option.value.id === "view-installed-skills",
    );
    expect(index).toBeGreaterThanOrEqual(0);
    choices.setSelectedIndex(index);
    await parsedEnter(setup);
    const browser = (await focusLive(setup, "installed-skill-browser")) as SelectRenderable;
    const expected = projection.installedSkills
      .filter((skill) => skill.address.source === "team-main")
      .map((skill) => JSON.stringify([skill.address.source, skill.address.path]));
    expect(browser.options.map((option) => option.value)).toEqual(expected);
    await parsedEscape(setup);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-details-pane"));
    expect(setup.captureCharFrame()).toContain("team-main");
    expect(setup.renderer.root.findDescendantById("source-view-tab-installed")).toBeDefined();
  } finally {
    setup.renderer.destroy();
  }
});

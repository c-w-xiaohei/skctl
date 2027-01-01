import { expect, test } from "bun:test";
import { testCoreRuntime } from "./test-core-runtime";
import { Effect } from "effect";
import {
  BoxRenderable,
  MarkdownRenderable,
  ScrollBoxRenderable,
  SelectRenderable,
  TextRenderable,
} from "@opentui/core";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { openMainPage } from "./main-page-controls";
import { skillAddressKey } from "../src/types";
import { directSourceCore, workspaceProjection } from "./direct-source.fixture";
import {
  readerAddress,
  readerContent,
  readerProjection,
  readerSecondAddress,
  readerSecondContent,
} from "./installed-reader.fixture";
import {
  enterInstalledAddress,
  enterLive,
  focusLive,
  openAllInstalledSkills,
  openInstallation,
  parsedEnter,
  parsedEscape,
  waitForReaderBody,
} from "./reader-test-controls";

type Setup = Awaited<ReturnType<typeof testRender>>;
const content = {
  ...readerContent,
  rawText: `${readerContent.rawText}${"padding\n".repeat(80)}`,
  markdownText: `${readerContent.markdownText}${"padding\n".repeat(80)}`,
};
async function mount(width = 120, height = 40) {
  const loads: string[] = [];
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(readerProjection(), {
          loadInstalledSkill: ({ address }) =>
            Effect.suspend(() => {
              loads.push(address.path);
              return Effect.succeed(address.path === "reference" ? readerSecondContent : content);
            }),
        })}
        exit={() => {}}
      />
    ),
    { width, height },
  );
  await openAllInstalledSkills(setup);
  await parsedEnter(setup);
  await waitForReaderBody(setup, "needle in prose");
  return { setup, loads };
}
async function toggleRaw(setup: Setup) {
  await enterLive(setup, "reader-more");
  await enterLive(setup, "reader-menu-raw");
  await setup.flush();
}
async function inventory(setup: Setup) {
  await focusLive(setup, "reader-scrollbox");
  await parsedEscape(setup);
  await setup.waitFor(
    () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-browser",
  );
}

test("Installed inventory keeps names primary, exposes problems in Details, and uses available list height", async () => {
  const base = readerProjection();
  const template = base.installedSkills[0]!;
  const projection = {
    ...base,
    installedSkills: Array.from({ length: 12 }, (_, index) => ({
      ...template,
      address: { source: "team-main", path: `entry-${index}` },
      name: `entry-${index}`,
      description: `Description ${index}`,
      owner: {
        ...template.owner,
        health: index === 11 ? ("missing" as const) : template.owner.health,
      },
      problems:
        index === 11
          ? [{ code: "SOURCE_MISSING", severity: "warning" as const, message: "Source missing" }]
          : [],
    })),
  };
  const setup = await testRender(
    () => <App {...testCoreRuntime()} core={directSourceCore(projection)} exit={() => {}} />,
    { width: 120, height: 40 },
  );
  try {
    const browser = await openAllInstalledSkills(setup);
    expect(browser.options.map((option) => option.value)).toEqual(
      projection.installedSkills.map((skill) =>
        JSON.stringify([skill.address.source, skill.address.path]),
      ),
    );
    expect(browser.options[0]!.name).toContain("entry-0");
    expect(browser.options[11]!.name).toContain("entry-11");
    expect(browser.height).toBeGreaterThan(10);
    expect(browser.screenY + browser.height).toBeLessThanOrEqual(40);
    for (let index = 1; index < 12; index++) {
      setup.mockInput.pressArrow("down");
      await setup.waitFor(() => browser.getSelectedIndex() === index);
    }
    await parsedEnter(setup);
    await openInstallation(setup);
    await setup.waitForFrame((frame) => frame.includes("Path: entry-11"));
    expect(setup.captureCharFrame()).toContain("missing");
    expect(setup.captureCharFrame()).toContain("Source missing");
  } finally {
    setup.renderer.destroy();
  }
});

test.each([120, 79])(
  "selected Skill exposes secondary facts in Reader Details at %i columns",
  async (width) => {
    const base = readerProjection();
    const skill = base.installedSkills[0]!;
    const setup = await testRender(
      () => (
        <App
          {...testCoreRuntime()}
          core={directSourceCore({
            ...base,
            installedSkills: [
              {
                ...skill,
                name: "broken-guide",
                description: "Recover an unavailable guide",
                owner: { ...skill.owner, health: "missing" },
                problems: [
                  { code: "SOURCE_MISSING", severity: "warning", message: "Source missing" },
                ],
              },
            ],
          })}
          exit={() => {}}
        />
      ),
      { width, height: 40 },
    );
    try {
      await openAllInstalledSkills(setup);
      await parsedEnter(setup);
      await openInstallation(setup);
      await setup.waitForFrame(
        (frame) => frame.includes("Path: guide") && frame.includes("Source missing"),
      );
      expect(setup.captureCharFrame()).toContain("broken-guide");
      expect(setup.captureCharFrame()).toContain("missing");
    } finally {
      setup.renderer.destroy();
    }
  },
);

test("Reader retains native Markdown while More opens and closes", async () => {
  const { setup, loads } = await mount();
  try {
    const scrollbox = setup.renderer.root.findDescendantById(
      "reader-scrollbox",
    ) as ScrollBoxRenderable;
    const markdown = scrollbox.getChildren().find((child) => child instanceof MarkdownRenderable);
    expect(!!markdown).toBe(true);
    await enterLive(setup, "reader-more");
    await parsedEscape(setup);
    expect(
      scrollbox.getChildren().find((child) => child instanceof MarkdownRenderable) === markdown,
    ).toBe(true);
    expect(loads).toEqual(["guide"]);
    expect(setup.captureCharFrame()).not.toContain("title: Guide");
  } finally {
    setup.renderer.destroy();
  }
});

test.each([120, 80, 79, 43])(
  "Reader is bounded and returns directly to its selected inventory row at %i columns",
  async (width) => {
    const { setup } = await mount(width);
    try {
      const body = await focusLive(setup, "reader-scrollbox");
      expect(body.screenX).toBeGreaterThanOrEqual(0);
      expect(body.screenX + body.width).toBeLessThanOrEqual(width);
      expect(body.screenY + body.height).toBeLessThanOrEqual(40);
      await inventory(setup);
      expect(
        (setup.renderer.currentFocusedRenderable as SelectRenderable).getSelectedOption()?.value,
      ).toBe(JSON.stringify([readerAddress.source, readerAddress.path]));
    } finally {
      setup.renderer.destroy();
    }
  },
);

test("Markdown source includes the complete file and supports native scrolling", async () => {
  const { setup } = await mount(120, 24);
  try {
    await toggleRaw(setup);
    const body = (await focusLive(setup, "reader-scrollbox")) as ScrollBoxRenderable;
    await setup.flush();
    expect(body.scrollHeight).toBeGreaterThan(body.height);
    expect(!!setup.renderer.root.findDescendantById("reader-line-15")).toBe(true);
    const before = body.scrollTop;
    await setup.mockMouse.scroll(body.screenX + 1, body.screenY + 1, "down");
    await setup.flush();
    expect(body.scrollTop).toBeGreaterThan(before);
    setup.mockInput.pressKey("HOME");
    await setup.flush();
    expect(body.scrollTop).toBe(0);
  } finally {
    setup.renderer.destroy();
  }
});

test("Reader More closes without changing its installed payload", async () => {
  const { setup } = await mount();
  try {
    await enterLive(setup, "reader-more");
    await parsedEscape(setup);
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("reader-more");
    await waitForReaderBody(setup, "needle in prose");
  } finally {
    setup.renderer.destroy();
  }
});

test("Reader retains per-Skill raw mode across A B A without reading twice", async () => {
  const { setup, loads } = await mount();
  try {
    await toggleRaw(setup);
    await inventory(setup);
    await enterInstalledAddress(setup, readerSecondAddress);
    await waitForReaderBody(setup, "other needle");
    await inventory(setup);
    await enterInstalledAddress(setup, readerAddress);
    await setup.waitForFrame((frame) => frame.includes("title: Guide"));
    expect(!!setup.renderer.root.findDescendantById("reader-line-15")).toBe(true);
    expect(loads).toEqual(["guide", "reference"]);
  } finally {
    setup.renderer.destroy();
  }
});

test("Reader remembers zero after scrolling raw content and Details back to the top", async () => {
  const { setup } = await mount(120, 24);
  try {
    await toggleRaw(setup);
    for (const id of ["reader-scrollbox", "reader-details"]) {
      if (id === "reader-details") {
        await openInstallation(setup);
        await enterLive(setup, "reader-details-metadata");
      }
      const body = (await focusLive(setup, id)) as ScrollBoxRenderable;
      await setup.flush();
      body.scrollTo(7);
      await setup.mockMouse.scroll(body.screenX, body.screenY, "down");
      await setup.flush();
      expect(body.scrollTop).toBeGreaterThan(0);
      body.scrollTo(0);
      await setup.mockMouse.scroll(body.screenX, body.screenY, "up");
      await setup.flush();
      await parsedEscape(setup);
      if (id === "reader-details") await inventory(setup);
      await enterInstalledAddress(setup, readerAddress);
      if (id === "reader-details") await openInstallation(setup);
      await setup.flush();
      expect((setup.renderer.root.findDescendantById(id) as ScrollBoxRenderable).scrollTop).toBe(0);
    }
  } finally {
    setup.renderer.destroy();
  }
});

test("Reader state survives a Scope round-trip and repeated responsive changes", async () => {
  const { setup, loads } = await mount();
  try {
    await toggleRaw(setup);
    await openMainPage(setup, "settings");
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("shell-scope-select"));
    for (const destination of ["global", "project", "global"]) {
      await enterLive(setup, "shell-scope-select");
      const choices = (await focusLive(setup, "scope-choices")) as SelectRenderable;
      const index = choices.options.findIndex((option) => option.value === destination);
      expect(index).toBeGreaterThanOrEqual(0);
      choices.setSelectedIndex(index);
      await parsedEnter(setup);
      await setup.waitForFrame((frame) => frame.toLowerCase().includes(destination));
    }
    await openAllInstalledSkills(setup);
    await parsedEnter(setup);
    expect(!!setup.renderer.root.findDescendantById("reader-line-15")).toBe(true);
    for (const width of [120, 79, 43, 80, 120]) {
      setup.resize(width, 40);
      await setup.flush();
      expect(setup.renderer.root.findDescendantById("reader-line-0")).toBeDefined();
      expect(
        (setup.renderer.root.findDescendantById("reader-identity") as TextRenderable).plainText,
      ).toBe("guide");
    }
    expect(loads).toEqual(["guide"]);
  } catch (error) {
    console.error("Reader scope round-trip", {
      focus: setup.renderer.currentFocusedRenderable?.id,
      frame: setup.captureCharFrame(),
      loads,
    });
    throw error;
  } finally {
    setup.renderer.destroy();
  }
});

test("Installation Escape restores Content before returning to the current inventory row", async () => {
  const { setup } = await mount();
  try {
    await openInstallation(setup);
    await focusLive(setup, "reader-details");
    await parsedEscape(setup);
    expect(setup.renderer.root.findDescendantById("reader-details")).toBeUndefined();
    await inventory(setup);
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-browser",
    );
  } finally {
    setup.renderer.destroy();
  }
});

test("Source workspace returns from Reader to the exact installed Skill and Source", async () => {
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(readerProjection(), {
          loadInstalledSkill: ({ address }) =>
            Effect.suspend(() =>
              Effect.succeed(
                address.path === readerSecondAddress.path ? readerSecondContent : readerContent,
              ),
            ),
        })}
        exit={() => {}}
      />
    ),
    { width: 79, height: 24 },
  );
  try {
    await setup.flush();
    await openMainPage(setup, "sources");
    await enterLive(setup, "source-browser");
    const rowId = `source-installed-skills-row-${encodeURIComponent(skillAddressKey(readerSecondAddress))}`;
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById(rowId));
    const row = setup.renderer.root.findDescendantById(rowId)!;
    await setup.waitFor(() => row.width > 0 && row.height > 0 && row.screenY > 0);
    await setup.flush();
    await setup.mockMouse.click(row.screenX + 1, row.screenY);
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "source-installed-skills",
    );
    await setup.waitFor(() => (row as BoxRenderable).backgroundColor.a > 0);
    expect((row.getChildren()[0]!.getChildren()[0] as TextRenderable).plainText).toBe("› ");
    await parsedEnter(setup);
    await waitForReaderBody(setup, "reference");
    await parsedEscape(setup);
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "source-installed-skills",
    );
    const restoredRow = setup.renderer.root.findDescendantById(rowId) as BoxRenderable;
    expect(restoredRow).toBeInstanceOf(BoxRenderable);
    expect(restoredRow.backgroundColor.a).toBeGreaterThan(0);
    expect((restoredRow.getChildren()[0]!.getChildren()[0] as TextRenderable).plainText).toBe("› ");
    expect(setup.captureCharFrame()).toContain(readerSecondAddress.source);
    await parsedEscape(setup);
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "source-browser");
  } catch (error) {
    console.error("Source Reader return", {
      focus: setup.renderer.currentFocusedRenderable?.id,
      frame: setup.captureCharFrame(),
    });
    throw error;
  } finally {
    setup.renderer.destroy();
  }
});

test.each([120, 80])(
  "empty Source opens its detail surface and restores its browser at %i columns",
  async (width) => {
    const setup = await testRender(
      () => (
        <App
          {...testCoreRuntime()}
          core={directSourceCore(workspaceProjection())}
          exit={() => {}}
        />
      ),
      { width, height: 40 },
    );
    try {
      await setup.flush();
      await openMainPage(setup, "sources");
      await enterLive(setup, "source-browser");
      await setup.waitFor(
        () => !!setup.renderer.root.findDescendantById("source-view-tab-settings"),
      );
      await enterLive(setup, "source-view-tab-settings");
      await setup.waitForFrame((frame) => frame.includes("https://github.com/acme/main"));
      await parsedEscape(setup);
      await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "source-browser");
    } finally {
      setup.renderer.destroy();
    }
  },
);

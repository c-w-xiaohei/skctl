/** @jsxImportSource @opentui/solid */
/**
 * Physical round trip: reviewing a Collection Use edit through the real App
 * and confirming the review hands the preview's impact back to Core verbatim.
 * Only Core can decide whether the evidence is stale; the TUI must never
 * re-derive or drop it.
 */
import { expect, test } from "bun:test";
import { SelectRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { Effect } from "effect";
import type { CollectionUseImpact, WorkspaceView } from "@skctl/core";
import { App } from "../src/app";
import { directSourceCore } from "./direct-source.fixture";
import { collectionsSourcesProjection } from "./collections-sources-operate.fixture";
import { enterLive, focusLive, live, parsedEnter } from "./reader-test-controls";
import { openMainPage } from "./main-page-controls";
import { openSettingsCategory } from "./settings-test-controls";
import { testCoreRuntime } from "./test-core-runtime";

type Setup = Awaited<ReturnType<typeof testRender>>;

const owner = {
  level: "project" as const,
  file: "/workspace/skctl/skctl.jsonc",
  pointer: "/use",
};

function useProjection(): WorkspaceView {
  const base = collectionsSourcesProjection();
  if (base.effective.status !== "complete") throw new Error("Expected complete fixture");
  return {
    ...base,
    configs: base.configs.map((config) => ({
      ...config,
      direct: {
        ...config.direct,
        collections: config.direct.collections.filter((collection) =>
          ["team", "docs"].includes(collection.id),
        ),
        collectionUse: (config.level === "project" ? ["team", "retired"] : ["docs"]).map(
          (collection, index) => ({
            collection,
            owner: {
              ...owner,
              level: config.level,
              file: config.file.file,
              pointer: `/use/${index}`,
            },
          }),
        ),
      },
    })),
    effective: {
      ...base.effective,
      use: ["docs", "retired", "team"],
      agent: { ...base.effective.agent, status: "available" as const },
      collectionsView: base.effective.collectionsView.slice(0, 2),
      collections: ["team", "docs"],
    },
  };
}

async function chooseAction(setup: Setup, id: string) {
  setup.mockInput.pressKey("p", { ctrl: true });
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "palette-choices");
  const list = live(setup, "palette-choices") as SelectRenderable;
  const index = list.options.findIndex((option) => option.value.id === id);
  expect(index).toBeGreaterThanOrEqual(0);
  for (let step = 0; step < index; step++) {
    setup.mockInput.pressArrow("down");
    await setup.renderOnce();
  }
  await parsedEnter(setup);
}

async function openConfigUse(setup: Setup) {
  await openMainPage(setup, "settings");
  await enterLive(setup, "shell-scope-select");
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById("scope-choices"));
  const scope = live(setup, "scope-choices") as SelectRenderable;
  const index = scope.options.findIndex((option) => option.value === "project");
  expect(index).toBeGreaterThanOrEqual(0);
  await focusLive(setup, scope.id);
  for (let step = 0; step < index; step++) {
    setup.mockInput.pressArrow("down");
    await setup.renderOnce();
  }
  await parsedEnter(setup);
  await openSettingsCategory(setup, "collections");
  await chooseAction(setup, "set-collection-use");
}

test("confirming the rendered Use review submits the exact previewed impact to setUse", async () => {
  const changes: unknown[] = [];
  const impacts: CollectionUseImpact[] = [];
  const core = directSourceCore(useProjection());
  core.previewCollectionUse = (request) =>
    Effect.suspend(() => {
      const impact: CollectionUseImpact = {
        kind: "collection-use",
        scope: "captured-workspace",
        limitation:
          "Only the captured workspace is inspected; other projects and external consumers are not rewritten.",
        baseline: `preview-${impacts.length}`,
        owner,
        oldCollections: ["team", "retired"],
        newCollections: request.collections,
        affectedSelectors: [],
        newlyExposed: [],
        removedAtOwner: [],
        retained: [],
        alternateOwners: [],
        currentComplete: false,
        proposedComplete: true,
        blockers: [],
        allowed: true,
      };
      impacts.push(impact);
      return Effect.succeed({ value: impact, diagnostics: [] });
    });
  core.setUse = (request) =>
    Effect.suspend(() => {
      changes.push(request);
      return Effect.succeed({
        value: {
          level: "project",
          file: owner.file,
          changed: true,
          use: { before: ["team", "retired"], after: [...request.collections] },
        },
        diagnostics: [],
      });
    });
  const setup = await testRender(() => <App {...testCoreRuntime()} core={core} exit={() => {}} />, {
    width: 120,
    height: 40,
  });
  try {
    await openConfigUse(setup);
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "collection-use-values",
    );
    // Drop retired, add docs, review and confirm.
    const list = live(setup, "collection-use-values") as SelectRenderable;
    await focusLive(setup, list.id);
    const move = async (id: string) => {
      const index = list.options.findIndex((option) => option.value === id);
      expect(index).toBeGreaterThanOrEqual(0);
      while (list.getSelectedIndex() < index) {
        setup.mockInput.pressArrow("down");
        await setup.renderOnce();
      }
      while (list.getSelectedIndex() > index) {
        setup.mockInput.pressArrow("up");
        await setup.renderOnce();
      }
    };
    await move("retired");
    await parsedEnter(setup);
    await move("docs");
    await parsedEnter(setup);
    await enterLive(setup, "collection-use-review");
    await setup.waitFor(
      () => !!setup.renderer.root.findDescendantById("collection-review-confirm"),
    );
    expect(changes).toEqual([]);
    expect(impacts).toHaveLength(1);
    await enterLive(setup, "collection-review-confirm");
    await setup.waitFor(() => changes.length === 1);
    const request = changes[0] as {
      readonly collections: readonly string[];
      readonly reviewedImpact?: unknown;
    };
    expect(request.collections).toEqual(["team", "docs"]);
    // Verbatim evidence: object identity with the preview, baseline included.
    expect(request.reviewedImpact).toBe(impacts[0]);
  } finally {
    setup.renderer.destroy();
  }
});

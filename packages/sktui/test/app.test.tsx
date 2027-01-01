import { expect, test } from "bun:test";
import { SelectRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import {
  InvalidArgument,
  ProviderUnavailable,
  WriteFailed,
  type CollectionView,
  type WorkspaceView,
  type MembershipBatchImpact,
} from "@skctl/core";
import type { TuiCore } from "../src/session";
import { directOwner, directSourceCore, workspaceProjection } from "./direct-source.fixture";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}
function remoteConfigProjection(): WorkspaceView {
  const base = workspaceProjection();
  return {
    ...base,
    configs: base.configs.map((config) =>
      config.level === "project"
        ? {
            ...config,
            direct: {
              ...config.direct,
              configSources: [
                {
                  id: "team-remote",
                  owner: {
                    level: "project",
                    file: "/workspace/skctl/skctl.jsonc",
                    pointer: "/configSources/team-remote",
                  },
                  binding: {
                    kind: "github",
                    origin: "https://github.com/acme/config",
                    root: "",
                    ref: "main",
                  },
                  adoption: { status: "not-adopted" },
                  contributed: { sources: [], collections: [] },
                },
              ],
            },
          }
        : config,
    ),
  };
}
const configObservation = (exactRevision: string) => ({
  value: {
    id: "team-remote",
    kind: "github" as const,
    exactRevision,
    contributions: { sources: [], collections: [] },
  },
  diagnostics: [],
});
const configImpact = (exactRevision: string) => ({
  value: {
    kind: "config-source-adopt" as const,
    id: "team-remote",
    owner: {
      level: "project" as const,
      file: "/workspace/skctl/skctl.jsonc",
      pointer: "/configSources/team-remote",
    },
    binding: {
      kind: "github" as const,
      origin: "https://github.com/acme/config",
      root: "",
      ref: "main",
    },
    exactRevision,
    declarationRetained: true,
    contributions: { sources: [], collections: [] },
    delta: {
      addedSources: [],
      changedSources: [],
      removedSources: [],
      addedCollections: [],
      changedCollections: [],
      removedCollections: [],
    },
    affectedInstalled: [],
    disappearingSelectors: [],
    blockers: [],
    allowed: true,
  },
  diagnostics: [],
});
import {
  parsedEnter as awaitParsedEnter,
  parsedEscape as awaitParsedEscape,
} from "./reader-test-controls";
import { openMainPage } from "./main-page-controls";
async function readySourceCommand(
  setup: Awaited<ReturnType<typeof testRender>>,
  id: "source-command-config-source",
) {
  await activateControl(setup, "source-view-tab-settings");
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById(id));
  return focusLive(setup, id);
}
async function readySourceBrowser(setup: Awaited<ReturnType<typeof testRender>>) {
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-browser"));
  await setup.renderOnce();
  await setup.waitFor(() => {
    const browser = setup.renderer.root.findDescendantById("source-browser");
    return !!browser && browser.height > 0 && browser.screenY > 0;
  });
  const browser = setup.renderer.root.findDescendantById("source-browser") as SelectRenderable;
  return browser;
}
async function focusLive(setup: Awaited<ReturnType<typeof testRender>>, id: string) {
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById(id));
  const control = setup.renderer.root.findDescendantById(id)!;
  control.focus();
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === id);
}
async function activateControl(setup: Awaited<ReturnType<typeof testRender>>, id: string) {
  await focusLive(setup, id);
  await awaitParsedEnter(setup);
}
async function populated(
  setup: Awaited<ReturnType<typeof testRender>>,
  scope: "collections" | "sources" | "all-installed-skills",
) {
  await setup.flush();
  await openMainPage(setup, scope === "all-installed-skills" ? "skills" : scope);
  const browser =
    scope === "collections"
      ? "collection-browser"
      : scope === "sources"
        ? "source-browser"
        : "installed-skill-browser";
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById(browser));
  if (scope !== "collections") await focusLive(setup, browser);
}
async function activatePaletteCommand(
  setup: Awaited<ReturnType<typeof testRender>>,
  recordId: string,
) {
  setup.mockInput.pressKey("p", { ctrl: true });
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "palette-choices");
  const choices = setup.renderer.currentFocusedRenderable as SelectRenderable;
  const index = choices.options.findIndex((option) => option.value.id === recordId);
  expect(index).toBeGreaterThanOrEqual(0);
  choices.setSelectedIndex(index);
  await awaitParsedEnter(setup);
}
async function openSourceCommand(
  setup: Awaited<ReturnType<typeof testRender>>,
  command:
    | "add-skills"
    | "check-updates"
    | "view-installed-skills"
    | "open-config"
    | "open-config-source"
    | "remove-source",
) {
  await focusLive(setup, "source-browser");
  await activatePaletteCommand(setup, command);
}
async function focusCollection(setup: Awaited<ReturnType<typeof testRender>>) {
  await populated(setup, "collections");
  await setup.waitForFrame((frame) => frame.includes("team"));
}
async function openProjectConfigSourceActions(setup: Awaited<ReturnType<typeof testRender>>) {
  await navigateProjectSettings(setup);
  await openSettingsCategory(setup, "config-sources");
  await setup.waitForFrame((frame) => frame.includes("team-remote"));
  await focusLive(setup, "config-config-source-browser");
  await awaitParsedEnter(setup);
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById("config-source-inspector"));
  await focusLive(setup, "config-command-config-observe");
}
async function navigateProjectSettings(setup: Awaited<ReturnType<typeof testRender>>) {
  await activatePaletteCommand(setup, "navigate.settings");
  await activateControl(setup, "shell-scope-select");
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById("scope-choices"));
  const choices = setup.renderer.root.findDescendantById("scope-choices") as SelectRenderable;
  const index = choices.options.findIndex((option) => option.value === "project");
  expect(index).toBeGreaterThanOrEqual(0);
  choices.setSelectedIndex(index);
  await awaitParsedEnter(setup);
}
function repairProjection() {
  return {
    ...workspaceProjection(),
    installedSkills: [
      {
        address: { source: "team-main", path: "review" },
        name: "review",
        description: "Repair target",
        owner: { source: "team-main", health: "healthy" as const },
        collections: [],
        selectors: [],
        selectorViews: { status: "unavailable" as const },
        aliases: [],
        problems: [],
      },
    ],
  };
}
const collectionOwner = {
  level: "project" as const,
  file: "/workspace/skctl/skctl.jsonc",
  pointer: "/collections/team",
};
function collectionProjection(members: CollectionView["members"] = []) {
  const base = workspaceProjection();
  if (base.effective.status !== "complete") throw new Error("expected complete fixture");
  return {
    ...base,
    configs: base.configs.map((config) =>
      config.level === "project"
        ? {
            ...config,
            direct: {
              ...config.direct,
              collections: [{ id: "team", owner: collectionOwner }],
            },
          }
        : config,
    ),
    effective: {
      ...base.effective,
      collections: ["team"],
      collectionsView: [
        {
          id: "team",
          declared: [collectionOwner],
          repository: { derived: false, producers: [] },
          members,
          references: [],
          links: [],
        },
      ],
    },
  };
}
async function openCollectionAction(
  setup: Awaited<ReturnType<typeof testRender>>,
  action:
    | "new-collection"
    | "add-membership"
    | "import-collection"
    | "add-reference"
    | "add-link"
    | "remove-collection",
) {
  await focusCollection(setup);
  await activatePaletteCommand(setup, action);
}
async function chooseCollectionAction(
  setup: Awaited<ReturnType<typeof testRender>>,
  action:
    | "new-collection"
    | "add-membership"
    | "import-collection"
    | "add-reference"
    | "add-link"
    | "remove-collection",
) {
  await activatePaletteCommand(setup, action);
}
async function openCollectionDetail(setup: Awaited<ReturnType<typeof testRender>>) {
  await populated(setup, "collections");
  const browser = setup.renderer.root.findDescendantById("collection-browser")!;
  browser.focus();
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "collection-browser");
  await awaitParsedEnter(setup);
  await setup.waitFor(() => !!setup.renderer.root.findDescendantById("collection-relationships"));
}
test("RENDER cancelled Import preview settles before opening a fresh Collection draft", async () => {
  const previewA = deferred<{
    readonly value: {
      readonly kind: "collection-import";
      readonly source: string;
      readonly destination: string;
      readonly owner: typeof collectionOwner;
      readonly additions: [];
      readonly skipped: [];
      readonly conflicts: [];
      readonly allowed: true;
    };
    readonly diagnostics: [];
  }>();
  const requests: unknown[] = [];
  let consumedA = 0;
  const base = directSourceCore(collectionProjection());
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={{
          ...base,
          previewImport: (request) =>
            Effect.suspend(() => {
              requests.push(request);
              return Effect.promise(() =>
                previewA.promise.then((value) => {
                  consumedA++;
                  return value;
                }),
              );
            }),
        }}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openCollectionAction(setup, "import-collection");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "collection-import-from",
    );
    await setup.mockInput.typeText("import-a");
    await setup.renderOnce();
    await activateControl(setup, "collection-import-review");
    await setup.waitFor(() => requests.length === 1);
    expect(requests).toEqual([{ level: "project", from: "import-a", into: "team" }]);
    await awaitParsedEscape(setup);
    previewA.resolve({
      value: {
        kind: "collection-import",
        source: "import-a",
        destination: "team",
        owner: collectionOwner,
        additions: [],
        skipped: [],
        conflicts: [],
        allowed: true,
      },
      diagnostics: [],
    });
    await setup.waitFor(() => !setup.renderer.root.findDescendantById("collection-import-from"));
    expect(requests).toHaveLength(1);
    expect(consumedA).toBe(1);
    await chooseCollectionAction(setup, "import-collection");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "collection-import-from",
    );
    await setup.mockInput.typeText("import-b");
    await setup.renderOnce();
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("collection-import-from");
    expect(setup.captureCharFrame()).toContain("import-b");
    expect(setup.captureCharFrame()).not.toContain("From: import-a");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER cancelled Membership preview settles before a fresh draft is opened", async () => {
  const previewA = deferred<{
    readonly value: MembershipBatchImpact;
    readonly diagnostics: [];
  }>();
  const previewB = deferred<{
    readonly value: MembershipBatchImpact;
    readonly diagnostics: [];
  }>();
  const requests: unknown[] = [];
  let consumedA = 0;
  const projection = {
    ...collectionProjection(),
    installedSkills: [
      {
        address: { source: "team-main", path: "guide" },
        name: "guide",
        description: "Guide",
        owner: { source: "team-main", health: "healthy" as const },
        collections: [],
        selectors: [],
        selectorViews: { status: "unavailable" as const },
        aliases: [],
        problems: [],
      },
    ],
  };
  const base = directSourceCore(projection);
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={{
          ...base,
          previewMembershipBatch: (request) =>
            Effect.suspend(() => {
              requests.push(request);
              return Effect.promise(() =>
                requests.length === 1
                  ? previewA.promise.then((value) => {
                      consumedA++;
                      return value;
                    })
                  : previewB.promise,
              );
            }),
        }}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  const openDraft = async (name: string, initial = false) => {
    if (initial) await openCollectionAction(setup, "add-membership");
    else await chooseCollectionAction(setup, "add-membership");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-choice",
    );
    await awaitParsedEnter(setup);
    await focusLive(setup, "installed-skill-name-0");
    await setup.mockInput.typeText(name);
    await activateControl(setup, "installed-skill-choice-submit");
  };
  try {
    await openDraft("-a", true);
    await setup.waitFor(() => requests.length === 1);
    expect(requests).toEqual([
      {
        level: "project",
        collection: "team",
        expectedOwner: collectionOwner,
        additions: [{ name: "guide-a", address: { source: "team-main", path: "guide" } }],
        removals: [],
      },
    ]);
    await awaitParsedEscape(setup);
    previewA.resolve({
      value: {
        kind: "membership-batch",
        collection: "team",
        decision: { kind: "direct", owner: collectionOwner },
        additions: [{ name: "guide-a", address: { source: "team-main", path: "guide" } }],
        removals: [],
        affected: [],
        blockers: [],
        effectful: true,
        allowed: true,
      },
      diagnostics: [],
    });
    await setup.waitFor(() => !setup.renderer.root.findDescendantById("installed-skill-choice"));
    expect(consumedA).toBe(1);
    await openDraft("-b");
    await setup.waitFor(() => requests.length === 2);
    expect(requests[1]).toEqual({
      level: "project",
      collection: "team",
      expectedOwner: collectionOwner,
      additions: [{ name: "guide-b", address: { source: "team-main", path: "guide" } }],
      removals: [],
    });
    expect(setup.renderer.root.findDescendantById("installed-skill-choice-submit")).toBeDefined();
    expect(setup.captureCharFrame()).toContain("guide-b");
    expect(setup.captureCharFrame()).not.toContain("Add to Collection");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER cancelled Membership draft ignores a late preview without changing memberships", async () => {
  const preview = deferred<{
    readonly value: MembershipBatchImpact;
    readonly diagnostics: [];
  }>();
  const changes: unknown[] = [];
  const projection = {
    ...collectionProjection(),
    installedSkills: [
      {
        address: { source: "team-main", path: "guide" },
        name: "guide",
        description: "Guide",
        owner: { source: "team-main", health: "healthy" as const },
        collections: [],
        selectors: [],
        selectorViews: { status: "unavailable" as const },
        aliases: [],
        problems: [],
      },
    ],
  };
  const base = directSourceCore(projection);
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={{
          ...base,
          previewMembershipBatch: () => Effect.promise(() => preview.promise),
          editMembers: (request) =>
            Effect.suspend(() => {
              changes.push(request);
              return Effect.succeed({
                value: { level: "project" as const, file: "skctl.jsonc", changed: true },
                diagnostics: [],
              });
            }),
        }}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openCollectionAction(setup, "add-membership");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-choice",
    );
    setup.mockInput.pressArrow("down");
    await awaitParsedEnter(setup);
    await activateControl(setup, "installed-skill-choice-submit");
    await awaitParsedEscape(setup);
    preview.resolve({
      value: {
        kind: "membership-batch",
        collection: "team",
        decision: { kind: "direct", owner: collectionOwner },
        additions: [{ name: "guide", address: { source: "team-main", path: "guide" } }],
        removals: [],
        affected: [],
        blockers: [],
        effectful: true,
        allowed: true,
      },
      diagnostics: [],
    });
    await setup.waitFor(() => !setup.renderer.root.findDescendantById("installed-skill-name-0"));
    expect(changes).toEqual([]);
    expect(!!setup.renderer.root.findDescendantById("collection-review-choice")).toBe(false);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER cancelled Membership removal settles before a fresh removal and never publishes its stale preview", async () => {
  const previewA = deferred<{
    readonly value: MembershipBatchImpact;
    readonly diagnostics: [];
  }>();
  const previewB = deferred<{
    readonly value: MembershipBatchImpact;
    readonly diagnostics: [];
  }>();
  const requests: unknown[] = [];
  let consumedA = 0;
  let consumedB = 0;
  const base = directSourceCore(
    collectionProjection([
      {
        name: "guide",
        address: { source: "team-main", path: "guide" },
        paths: [
          {
            kind: "direct",
            collection: "team",
            entryName: "guide",
            owner: { ...collectionOwner, pointer: "/collections/team/members/guide" },
          },
        ],
      },
    ]),
  );
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={{
          ...base,
          previewMembershipBatch: (request) =>
            Effect.suspend(() => {
              requests.push(request);
              return Effect.promise(() =>
                requests.length === 1
                  ? previewA.promise.then((value) => {
                      consumedA++;
                      return value;
                    })
                  : previewB.promise.then((value) => {
                      consumedB++;
                      return value;
                    }),
              );
            }),
        }}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  const beginRemoval = async () => {
    await activateControl(setup, "collection-more");
    await setup.waitFor(
      () => !!setup.renderer.root.findDescendantById("collection-current-membership.remove"),
    );
    await activateControl(setup, "collection-current-membership.remove");
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("membership-removal-plan"));
  };
  try {
    await openCollectionDetail(setup);
    await beginRemoval();
    await setup.waitFor(() => requests.length === 1);
    expect(requests).toEqual([
      {
        level: "project",
        collection: "team",
        expectedOwner: collectionOwner,
        additions: [],
        removals: [
          {
            name: "guide",
            expectedAddress: { source: "team-main", path: "guide" },
          },
        ],
      },
    ]);
    await awaitParsedEscape(setup);
    previewA.resolve({
      value: {
        kind: "membership-batch",
        collection: "team",
        decision: { kind: "direct", owner: collectionOwner },
        additions: [],
        removals: [
          {
            name: "guide",
            expectedAddress: { source: "team-main", path: "stale-a" },
          },
        ],
        affected: [],
        blockers: [],
        effectful: true,
        allowed: true,
      },
      diagnostics: [],
    });
    await setup.waitFor(() => consumedA === 1);
    await setup.waitFor(() => !setup.renderer.root.findDescendantById("collection-review-choice"));
    await setup.waitFor(() => !setup.renderer.root.findDescendantById("membership-removal-plan"));
    await beginRemoval();
    await setup.waitFor(() => requests.length === 2);
    expect(consumedA).toBe(1);
    expect(consumedB).toBe(0);
    expect(setup.captureCharFrame()).not.toContain("stale-a");
    expect(setup.renderer.currentFocusedRenderable?.id).not.toBe("collection-review-choice");
    previewB.resolve({
      value: {
        kind: "membership-batch",
        collection: "team",
        decision: { kind: "direct", owner: collectionOwner },
        additions: [],
        removals: [
          {
            name: "guide",
            expectedAddress: { source: "team-main", path: "guide" },
          },
        ],
        affected: [
          {
            selector: "current-b:guide",
            address: { source: "team-main", path: "guide" },
            paths: [],
          },
        ],
        blockers: [],
        effectful: true,
        allowed: true,
      },
      diagnostics: [],
    });
    await setup.waitForFrame((frame) => frame.includes("Affected: current-b:guide"));
    const membershipFrame = setup.captureCharFrame();
    expect(consumedB).toBe(1);
    expect(membershipFrame).toContain("Remove from team");
    expect(membershipFrame).toContain("Remove: guide");
    expect(membershipFrame).toContain("team-main/guide");
    expect(membershipFrame).toContain("Affected: current-b:guide");
    expect(membershipFrame).not.toContain("stale-a");
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("membership-removal-plan");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER stale Collection removal preview completion cannot replace a newer same-kind removal", async () => {
  const previewA = deferred<{
    readonly value: {
      readonly kind: "collection-removal";
      readonly owner: typeof collectionOwner;
      readonly decision: {
        readonly kind: "direct";
        readonly owner: typeof collectionOwner;
      };
      readonly repository: {
        readonly derived: false;
        readonly producers: [];
      };
      readonly disappearingSelectors: readonly {
        readonly selector: string;
        readonly address: {
          readonly source: string;
          readonly path: string;
        };
        readonly paths: [];
      }[];
      readonly retainedSelectors: [];
      readonly blockers: [];
      readonly allowed: true;
    };
    readonly diagnostics: [];
  }>();
  const previewB = deferred<{
    readonly value: {
      readonly kind: "collection-removal";
      readonly owner: typeof collectionOwner;
      readonly decision: {
        readonly kind: "direct";
        readonly owner: typeof collectionOwner;
      };
      readonly repository: {
        readonly derived: false;
        readonly producers: [];
      };
      readonly disappearingSelectors: readonly {
        readonly selector: string;
        readonly address: {
          readonly source: string;
          readonly path: string;
        };
        readonly paths: [];
      }[];
      readonly retainedSelectors: [];
      readonly blockers: [];
      readonly allowed: true;
    };
    readonly diagnostics: [];
  }>();
  const requests: unknown[] = [];
  let consumedA = 0;
  let consumedB = 0;
  const base = directSourceCore(collectionProjection());
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={{
          ...base,
          previewCollectionRemoval: (request) =>
            Effect.suspend(() => {
              requests.push(request);
              return Effect.promise(() =>
                requests.length === 1
                  ? previewA.promise.then((value) => {
                      consumedA++;
                      return value;
                    })
                  : previewB.promise.then((value) => {
                      consumedB++;
                      return value;
                    }),
              );
            }),
        }}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openCollectionAction(setup, "remove-collection");
    await setup.waitFor(() => requests.length === 1);
    expect(requests).toEqual([{ level: "project", collection: "team" }]);
    await awaitParsedEscape(setup);
    await chooseCollectionAction(setup, "remove-collection");
    await setup.waitFor(() => requests.length === 2);
    previewA.resolve({
      value: {
        kind: "collection-removal",
        owner: collectionOwner,
        decision: { kind: "direct", owner: collectionOwner },
        repository: { derived: false, producers: [] },
        disappearingSelectors: [],
        retainedSelectors: [],
        blockers: [],
        allowed: true,
      },
      diagnostics: [],
    });
    await setup.renderOnce();
    expect(consumedA).toBe(1);
    expect(consumedB).toBe(0);
    expect(setup.captureCharFrame()).toContain("team");
    expect(setup.captureCharFrame()).toContain("team");
    expect(setup.captureCharFrame()).not.toContain("Remove Collection");
    expect(setup.renderer.currentFocusedRenderable?.id).not.toBe("collection-review-choice");
    previewB.resolve({
      value: {
        kind: "collection-removal",
        owner: collectionOwner,
        decision: { kind: "direct", owner: collectionOwner },
        repository: { derived: false, producers: [] },
        disappearingSelectors: [
          {
            selector: "team-b:guide-b",
            address: { source: "team-b-main", path: "guide-b" },
            paths: [],
          },
        ],
        retainedSelectors: [],
        blockers: [],
        allowed: true,
      },
      diagnostics: [],
    });
    await setup.waitForFrame((frame) => frame.includes("Remove Collection"));
    const collectionFrame = setup.captureCharFrame();
    expect(consumedB).toBe(1);
    expect(collectionFrame).toContain("Remove Collection");
    expect(collectionFrame).toContain(
      "Owner: project: /workspace/skctl/skctl.jsonc /collections/team",
    );
    expect(collectionFrame).toContain("Disappears: team-b:guide-b");
    expect(collectionFrame).not.toContain("Collections 0/1");
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("collection-review-choice");
  } finally {
    setup.renderer.destroy();
  }
});
const blockedSourceRemoval = () => ({
  kind: "source-removal" as const,
  source: "team-main",
  owner: directOwner,
  installed: [{ source: "team-main", path: "review" }],
  repairs: [
    {
      address: { source: "team-main", path: "review" },
      actions: ["rebind", "uninstall"] as const,
    },
  ],
  blockers: [
    {
      reason: "installed" as const,
      address: { source: "team-main", path: "review" },
    },
  ],
  allowed: false,
});
async function openSourceRemoval(setup: Awaited<ReturnType<typeof testRender>>) {
  await populated(setup, "sources");
  await openSourceCommand(setup, "remove-source");
  await setup.waitFor(
    () => setup.renderer.currentFocusedRenderable?.id === "source-removal-choice",
  );
}
test("RENDER keyboard Sources browser selects a contributed Source then exposes its named Config Source command", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(workspaceProjection())} exit={() => {}} />
    ),
    {
      width: 120,
      height: 40,
    },
  );
  try {
    await setup.flush();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const skills = setup.renderer.root.findDescendantById("shell-section-tab-skills")!;
    skills.focus();
    setup.mockInput.pressKey("ARROW_RIGHT");
    await setup.flush();
    setup.mockInput.pressKey("ARROW_RIGHT");
    await setup.flush();
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-browser"));
    const browser = setup.renderer.root.findDescendantById("source-browser") as SelectRenderable;
    browser.focus();
    setup.mockInput.pressArrow("down");
    await setup.flush();
    const contributed = setup.renderer.root.findDescendantById(
      "source-browser",
    ) as SelectRenderable;
    contributed.focus();
    await setup.waitFor(
      () =>
        setup.renderer.currentFocusedRenderable === contributed &&
        contributed.getSelectedOption()?.value === "team-config/lark",
    );
    await awaitParsedEnter(setup);
    await setup.flush();
    await readySourceCommand(setup, "source-command-config-source");
    await awaitParsedEnter(setup);
    await setup.flush();
    await setup.waitFor(
      () => !!setup.renderer.root.findDescendantById("config-config-source-browser"),
    );
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER zero-owned Source exposes its named Installed Skills command and reversibly shows no filtered results", async () => {
  let loads = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection({ includeDirect: false }), {
          loadInstalledSkill: (request) =>
            Effect.suspend(() => {
              loads++;
              return Effect.succeed({
                address: request.address,
                name: request.address.path,
                description: "",
                rawText: "",
                markdownText: "",
              });
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await setup.flush();
    const skills = setup.renderer.root.findDescendantById("shell-section-tab-skills")!;
    skills.focus();
    setup.mockInput.pressKey("ARROW_RIGHT");
    await setup.flush();
    setup.mockInput.pressKey("ARROW_RIGHT");
    await setup.flush();
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-browser"));
    const browser = setup.renderer.root.findDescendantById("source-browser")!;
    browser.focus();
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "source-browser");
    await awaitParsedEnter(setup);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-details-pane"));
    await setup.waitForFrame((frame) => frame.includes("No installed Skills"));
    expect(setup.captureCharFrame()).toContain("team-config/lark");
    expect(loads).toBe(0);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Add Skills selects observed eligible roots, disables installed roots, and installs the exact revision once", async () => {
  const calls: unknown[] = [];
  const projection = {
    ...workspaceProjection(),
    installedSkills: [
      {
        address: { source: "team-main", path: "installed" },
        name: "installed",
        description: "Already here",
        owner: { source: "team-main", health: "healthy" as const },
        collections: [],
        selectors: [],
        selectorViews: { status: "unavailable" as const },
        aliases: [],
        problems: [],
      },
    ],
  };
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(projection, {
          discoverSkills: (request) =>
            Effect.succeed({
              value: {
                source: request.source,
                kind: "github",
                exactRevision: "reviewed",
                candidates: [
                  {
                    path: "installed",
                    name: "installed",
                    description: "Already here",
                  },
                  { path: "new", name: "new", description: "Install me" },
                ],
              },
              diagnostics: [],
            }),
          installSkills: (request) =>
            Effect.suspend(() => {
              calls.push(request);
              return Effect.succeed({ value: [], diagnostics: [] });
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await activatePaletteCommand(setup, "add-skills");
    await setup.waitForFrame((frame) => frame.includes("Install Skills") && frame.includes("new"));
    expect(setup.captureCharFrame()).not.toContain("[-] Installed installed");
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("source-operation-selection");
    await setup.mockInput.typeText(" ");
    await setup.flush();
    await activateControl(setup, "source-operation-submit");
    await setup.waitFor(() => calls.length === 1);
    expect(calls).toEqual([{ source: "team-main", paths: ["new"], exactRevision: "reviewed" }]);
    await setup.waitFor(
      () => !setup.renderer.root.findDescendantById("source-operation-selection"),
    );
    expect(!!setup.renderer.root.findDescendantById("installed-result-view")).toBe(false);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Source observation Cancel waits for an abort-ignoring provider and never publishes selection", async () => {
  const pending = deferred<Effect.Success<ReturnType<TuiCore["discoverSkills"]>>>();
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          discoverSkills: () =>
            // Abort-ignoring provider: interruption is unrecoverable inside
            // interruptible regions, so the conversion sits behind an
            // uninterruptible boundary. The interruptible wait is where the
            // cancellation lands, and the answer continues in the
            // uninterruptible remainder until the pending release arrives;
            // the interruption already requested dominates the late success
            // exactly as the runtime's own redelivery would.
            Effect.uninterruptible(
              Effect.interruptible(
                Effect.callback<Effect.Success<ReturnType<TuiCore["discoverSkills"]>>>((resume) => {
                  void pending.promise.then((value) => resume(Effect.succeed(value)));
                }),
              ).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterrupts(cause)
                    ? Effect.callback<Effect.Success<ReturnType<TuiCore["discoverSkills"]>>>(
                        (resume) => {
                          void pending.promise.then((value) => resume(Effect.succeed(value)));
                        },
                      ).pipe(Effect.flatMap(() => Effect.interrupt))
                    : Effect.failCause(cause),
                ),
              ),
            ),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await activatePaletteCommand(setup, "add-skills");
    await setup.waitForFrame((frame) => frame.includes("Finding Skills"));
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("source-observation-progress");
    await awaitParsedEnter(setup);
    setup.mockInput.pressKey("p", { ctrl: true });
    await setup.waitForFrame((frame) => frame.includes("Stopping."));
    expect(!!setup.renderer.root.findDescendantById("palette-choices")).toBe(false);
    pending.resolve({
      value: {
        source: "team-main",
        kind: "github",
        exactRevision: "late",
        candidates: [],
      },
      diagnostics: [],
    });
    await setup.waitFor(
      () => !setup.renderer.root.findDescendantById("source-observation-overlay"),
    );
    setup.mockInput.pressKey("p", { ctrl: true });
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "palette-choices");
    await setup.waitForFrame((frame) => frame.includes("Actions"));
    expect(setup.captureCharFrame()).not.toContain("Source Selection");
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("palette-choices");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER retry observation Cancel retains cancellation ownership until its late result settles", async () => {
  let attempts = 0;
  const pending = deferred<Effect.Success<ReturnType<TuiCore["discoverSkills"]>>>();
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          discoverSkills: () =>
            Effect.suspend(() => {
              attempts++;
              if (attempts === 1)
                return Effect.fail(new ProviderUnavailable({ message: "offline" }));
              // Same abort-ignoring provider shape as the initial-observation
              // cancel test: the interruptible wait receives the cancellation,
              // and the uninterruptible remainder waits for the pending release
              // before the interruption dominates the late success.
              return Effect.uninterruptible(
                Effect.interruptible(
                  Effect.callback<Effect.Success<ReturnType<TuiCore["discoverSkills"]>>>(
                    (resume) => {
                      void pending.promise.then((value) => resume(Effect.succeed(value)));
                    },
                  ),
                ).pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterrupts(cause)
                      ? Effect.callback<Effect.Success<ReturnType<TuiCore["discoverSkills"]>>>(
                          (resume) => {
                            void pending.promise.then((value) => resume(Effect.succeed(value)));
                          },
                        ).pipe(Effect.flatMap(() => Effect.interrupt))
                      : Effect.failCause(cause),
                  ),
                ),
              );
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await activatePaletteCommand(setup, "add-skills");
    await setup.waitForFrame((frame) => frame.includes("Could not find Skills"));
    await setup.renderOnce();
    await setup.waitForFrame((frame) => frame.includes("Retry"));
    await focusLive(setup, "source-observation-progress");
    await activateControl(setup, "source-observation-retry");
    await setup.waitForFrame((frame) => frame.includes("Finding Skills"));
    await activateControl(setup, "source-observation-progress");
    setup.mockInput.pressKey("p", { ctrl: true });
    await setup.waitForFrame((frame) => frame.includes("Stopping."));
    expect(!!setup.renderer.root.findDescendantById("palette-choices")).toBe(false);
    pending.resolve({
      value: {
        source: "team-main",
        kind: "github",
        exactRevision: "late-retry",
        candidates: [],
      },
      diagnostics: [],
    });
    await setup.waitFor(
      () => !setup.renderer.root.findDescendantById("source-observation-overlay"),
    );
    setup.mockInput.pressKey("p", { ctrl: true });
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "palette-choices");
    await setup.waitForFrame((frame) => frame.includes("Actions"));
    expect(setup.captureCharFrame()).not.toContain("Source Selection");
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("palette-choices");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Config observation Retry repeats observe and preview without checking Source updates", async () => {
  const calls: unknown[] = [];
  let observes = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(remoteConfigProjection(), {
          observeConfigSource: (request) =>
            Effect.suspend(() => {
              calls.push(["observe", request]);
              if (++observes === 1)
                return Effect.fail(new ProviderUnavailable({ message: "offline" }));
              const observation = configObservation("retry-commit");
              return Effect.succeed({
                ...observation,
                value: { ...observation.value, id: request.id },
              });
            }),
          previewConfigAdoption: (request) =>
            Effect.suspend(() => {
              calls.push(["preview", request]);
              const impact = configImpact(request.exactRevision);
              return Effect.succeed({ ...impact, value: { ...impact.value, id: request.id } });
            }),
          checkUpdate: (request) =>
            Effect.suspend(() => {
              calls.push(["check-update", request]);
              return Effect.die(new Error("Config retry must not check Source updates"));
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openProjectConfigSourceActions(setup);
    await awaitParsedEnter(setup);
    await setup.waitForFrame((frame) => frame.includes("offline"));
    await activateControl(setup, "source-observation-retry");
    await setup.waitForFrame((frame) => frame.includes("Exact revision: retry-commit"));
    expect(calls).toEqual([
      ["observe", { id: "team-remote" }],
      ["observe", { id: "team-remote" }],
      [
        "preview",
        {
          id: "team-remote",
          exactRevision: "retry-commit",
          observation: {
            id: "team-remote",
            kind: "github",
            exactRevision: "retry-commit",
            contributions: { sources: [], collections: [] },
          },
        },
      ],
    ]);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER cancelled Config preview settles before a fresh observation without publishing its stale impact", async () => {
  const previewA = deferred<ReturnType<typeof configImpact>>();
  const observationB = deferred<ReturnType<typeof configObservation>>();
  let observes = 0;
  let previews = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(remoteConfigProjection(), {
          observeConfigSource: () =>
            Effect.suspend(() => {
              observes++;
              return observes === 1
                ? Effect.succeed(configObservation("preview-a"))
                : Effect.promise(() => observationB.promise);
            }),
          previewConfigAdoption: () =>
            Effect.suspend(() =>
              ++previews === 1
                ? Effect.promise(() => previewA.promise)
                : Effect.succeed(configImpact("preview-b")),
            ),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  const observeAgain = async () => {
    await focusLive(setup, "config-command-config-observe");
    await awaitParsedEnter(setup);
  };
  try {
    await openProjectConfigSourceActions(setup);
    await awaitParsedEnter(setup);
    await setup.waitFor(() => previews === 1);
    await setup.waitForFrame((frame) => frame.includes("Observing Config"));
    await awaitParsedEscape(setup);
    previewA.resolve(configImpact("stale-preview"));
    await setup.waitFor(
      () => !setup.renderer.root.findDescendantById("source-observation-overlay"),
    );
    await observeAgain();
    await setup.waitForFrame((frame) => frame.includes("Observing Config"));
    expect(setup.captureCharFrame()).toContain("Observing Config");
    expect(setup.captureCharFrame()).not.toContain("Exact revision: stale-preview");
    expect(observes).toBe(2);
    expect(previews).toBe(1);
    observationB.resolve(configObservation("current-observation"));
    await setup.waitForFrame((frame) => frame.includes("Reviewed commit: preview-b"));
    expect(previews).toBe(2);
    await awaitParsedEscape(setup);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER cancelled Config retry settles before a fresh observation without publishing its stale impact", async () => {
  const retryPreview = deferred<ReturnType<typeof configImpact>>();
  const observationB = deferred<ReturnType<typeof configObservation>>();
  const adopts: unknown[] = [];
  let observes = 0;
  let previews = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(remoteConfigProjection(), {
          observeConfigSource: () =>
            Effect.suspend(() => {
              observes++;
              if (observes === 1)
                return Effect.fail(new ProviderUnavailable({ message: "offline" }));
              if (observes === 2) return Effect.succeed(configObservation("retry-observation"));
              return Effect.promise(() => observationB.promise);
            }),
          previewConfigAdoption: () =>
            Effect.suspend(() =>
              ++previews === 1
                ? Effect.promise(() => retryPreview.promise)
                : Effect.succeed(configImpact("current-retry")),
            ),
          adoptConfigSource: (request) =>
            Effect.suspend(() => {
              adopts.push(request);
              return Effect.succeed({ value: undefined, diagnostics: [] });
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  const observeAgain = async () => {
    await focusLive(setup, "config-command-config-observe");
    await awaitParsedEnter(setup);
  };
  try {
    await openProjectConfigSourceActions(setup);
    await awaitParsedEnter(setup);
    await setup.waitForFrame((frame) => frame.includes("offline"));
    await activateControl(setup, "source-observation-retry");
    await setup.waitFor(() => previews === 1);
    await awaitParsedEscape(setup);
    retryPreview.resolve(configImpact("stale-retry"));
    await setup.waitFor(
      () => !setup.renderer.root.findDescendantById("source-observation-overlay"),
    );
    await observeAgain();
    await setup.waitForFrame((frame) => frame.includes("Observing Config"));
    expect(setup.captureCharFrame()).toContain("Observing Config");
    expect(setup.captureCharFrame()).not.toContain("Exact revision: stale-retry");
    expect(observes).toBe(3);
    expect(previews).toBe(1);
    observationB.resolve(configObservation("current-observation"));
    await setup.waitForFrame((frame) => frame.includes("Reviewed commit: current-retry"));
    expect(previews).toBe(2);
    const errors: unknown[][] = [];
    const originalConsoleError = console.error;
    const originalStderrWrite = process.stderr.write;
    console.error = (...args: unknown[]) => {
      errors.push(args);
      originalConsoleError(...args);
    };
    process.stderr.write = ((...args: Parameters<typeof process.stderr.write>) => {
      errors.push(args);
      return originalStderrWrite.call(process.stderr, ...args);
    }) as typeof process.stderr.write;
    try {
      await awaitParsedEscape(setup);
      await setup.waitFor(
        () => setup.renderer.currentFocusedRenderable?.id === "config-command-config-observe",
      );
    } finally {
      console.error = originalConsoleError;
      process.stderr.write = originalStderrWrite;
    }
    const logged = errors.map((args) => args.map(String).join(" ")).join("\n");
    expect(logged).not.toContain("Error in global keypress handler");
    expect(logged).not.toContain("configOperation().impact");
    await awaitParsedEnter(setup);
    await setup.renderOnce();
    expect(adopts).toEqual([]);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Source browser pointer opens direct and contributed rows exactly once", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(workspaceProjection())} exit={() => {}} />
    ),
    { width: 120, height: 40 },
  );
  try {
    await setup.flush();
    const skills = setup.renderer.root.findDescendantById("shell-section-tab-skills")!;
    skills.focus();
    setup.mockInput.pressKey("ARROW_RIGHT");
    await setup.flush();
    setup.mockInput.pressKey("ARROW_RIGHT");
    await setup.flush();
    const direct = await readySourceBrowser(setup);
    await setup.mockMouse.click(direct.screenX + 1, direct.screenY);
    await setup.flush();
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-view-tab-settings"));
    expect(setup.captureCharFrame()).toContain("team-main");
    expect(!!setup.renderer.root.findDescendantById("source-browser")).toBe(true);
    await awaitParsedEscape(setup);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-browser"));
    const contributed = await readySourceBrowser(setup);
    await setup.mockMouse.click(contributed.screenX + 1, contributed.screenY + 1);
    await setup.flush();
    await activateControl(setup, "source-view-tab-settings");
    await setup.waitFor(
      () => !!setup.renderer.root.findDescendantById("source-command-config-source"),
    );
    expect(setup.captureCharFrame()).toContain("team-config/lark");
    expect(!!setup.renderer.root.findDescendantById("source-browser")).toBe(true);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Project Source browser initializes its visual first row before contextual actions", async () => {
  const calls: unknown[] = [];
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          discoverSkills: (request) =>
            Effect.suspend(() => {
              calls.push(request);
              return Effect.succeed({
                value: { source: request.source, kind: "github", candidates: [] },
                diagnostics: [],
              });
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await openSourceCommand(setup, "add-skills");
    await setup.waitFor(() => calls.length === 1);
    expect(calls).toEqual([{ source: "team-main" }]);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Project contributed Source installs selected observed roots at its exact revision", async () => {
  const calls: unknown[] = [];
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          discoverSkills: (request) =>
            Effect.suspend(() => {
              calls.push(["discover", request]);
              return Effect.succeed({
                value: {
                  source: request.source,
                  kind: "github",
                  exactRevision: "contributed-install",
                  candidates: [{ path: "review", name: "review", description: "Review" }],
                },
                diagnostics: [],
              });
            }),
          installSkills: (request) =>
            Effect.suspend(() => {
              calls.push(["install", request]);
              return Effect.succeed({ value: [], diagnostics: [] });
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await setup.flush();
    await activateControl(setup, "shell-section-tab-sources");
    const browser = await readySourceBrowser(setup);
    browser.setSelectedIndex(1);
    await activateControl(setup, "workspace-action-add-skills");
    await setup.waitForFrame((frame) => frame.includes("[ ] review"));
    await focusLive(setup, "source-operation-selection");
    await setup.mockInput.typeText(" ");
    await setup.flush();
    await activateControl(setup, "source-operation-submit");
    await setup.waitFor(() => calls.length === 2);
    expect(calls).toEqual([
      ["discover", { source: "team-config/lark" }],
      [
        "install",
        {
          source: "team-config/lark",
          paths: ["review"],
          exactRevision: "contributed-install",
        },
      ],
    ]);
  } finally {
    setup.renderer.destroy();
  }
});
test.each(["team-main", "team-config/lark"])(
  "RENDER Source %s updates selected Changed roots through its workbench",
  async (source) => {
    const base = workspaceProjection();
    const projection: WorkspaceView = {
      ...base,
      installedSkills: ["changed", "old", "same"].map((path) => ({
        address: { source, path },
        name: path,
        description: path,
        owner: { source, health: "healthy" },
        collections: [],
        selectors: [],
        selectorViews: { status: "complete", values: [] },
        aliases: [],
        problems: [],
      })),
    };
    const calls: unknown[] = [];
    const setup = await testRender(
      () => (
        <App
          {...testCoreRuntime()}
          core={directSourceCore(projection, {
            getUpdateBaseline: () =>
              Effect.succeed({ value: "reviewed-baseline", diagnostics: [] }),
            checkUpdate: (request) =>
              Effect.suspend(() => {
                return Effect.succeed({
                  value: {
                    source: request.source,
                    kind: "github",
                    exactRevision: "d".repeat(40),
                    baseline: "reviewed-baseline",
                    changed: [{ path: "changed", name: "changed", description: "Changed" }],
                    added: [{ path: "new", name: "new", description: "New" }],
                    removed: [{ path: "old", name: "old", description: "Removed" }],
                    unchanged: [{ path: "same", name: "same", description: "Unchanged" }],
                  },
                  diagnostics: [],
                });
              }),
            updateSkills: (request) =>
              Effect.suspend(() => {
                calls.push(request);
                return Effect.succeed({ value: undefined, diagnostics: [] });
              }),
            installSkills: () =>
              Effect.suspend(() => {
                return Effect.die(new Error("Updates must not install new roots"));
              }),
            uninstallSkills: () =>
              Effect.suspend(() => {
                return Effect.die(new Error("Updates must not uninstall removed roots"));
              }),
          })}
          exit={() => {}}
        />
      ),
      { width: 120, height: 40 },
    );
    try {
      await setup.flush();
      await activateControl(setup, "shell-section-tab-sources");
      const browser = await readySourceBrowser(setup);
      browser.setSelectedIndex(source === "team-main" ? 0 : 1);
      browser.focus();
      setup.mockInput.pressKey("p", { ctrl: true });
      await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "palette-choices");
      const choices = setup.renderer.root.findDescendantById("palette-choices") as SelectRenderable;
      const check = choices.options.findIndex((option) => option.value.id === "check-updates");
      expect(check).toBeGreaterThanOrEqual(0);
      choices.setSelectedIndex(check);
      await awaitParsedEnter(setup);
      await setup.waitFor(() => !!setup.renderer.root.findDescendantById("updates-browser"));
      await activateControl(setup, "updates-browser");
      await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-updates-browser"));
      await setup.waitForFrame((frame) => frame.includes("changed"));
      expect(setup.renderer.root.findDescendantById("source-operation-selection")).toBeUndefined();
      expect(calls).toEqual([]);
      await focusLive(setup, "source-updates-browser");
      setup.mockInput.pressKey(" ");
      await setup.renderOnce();
      await activateControl(setup, "source-updates-update-all");
      await setup.waitFor(() => calls.length === 1);
      expect(calls).toEqual([
        {
          source,
          paths: ["changed"],
          exactRevision: "d".repeat(40),
          expectedBaseline: "reviewed-baseline",
        },
      ]);
    } catch (cause) {
      throw new Error(
        `Source update entry; focus=${setup.renderer.currentFocusedRenderable?.id}\n${setup.captureCharFrame()}`,
        { cause },
      );
    } finally {
      setup.renderer.destroy();
    }
  },
);
test("RENDER contributed Source filters unhealthy Installed Skills and restores its Source", async () => {
  const projection = {
    ...workspaceProjection(),
    installedSkills: [
      {
        address: { source: "team-config/lark", path: "doc" },
        name: "doc",
        description: "Lark",
        owner: {
          source: "team-config/lark",
          health: "unresolved-config" as const,
        },
        collections: [],
        selectors: [],
        selectorViews: { status: "unavailable" as const },
        aliases: [],
        problems: [],
      },
    ],
  };
  const setup = await testRender(
    () => <App {...testCoreRuntime()} core={directSourceCore(projection)} exit={() => {}} />,
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    setup.mockInput.pressArrow("down");
    await setup.flush();
    await openSourceCommand(setup, "view-installed-skills");
    await setup.waitForFrame((frame) => frame.includes("Filter (1)") && frame.includes("doc"));
    const browser = setup.renderer.root.findDescendantById(
      "installed-skill-browser",
    ) as SelectRenderable;
    expect(browser.options.map((option) => option.value)).toEqual([
      JSON.stringify(["team-config/lark", "doc"]),
    ]);
    await activateControl(setup, "open-skills-filter");
    await setup.waitForFrame((frame) => frame.includes("Source: team-config/lark"));
    await activateControl(setup, "skills-filter-reset-source");
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-browser"));
    expect(
      (
        setup.renderer.root.findDescendantById("source-browser") as SelectRenderable
      ).getSelectedOption()?.value,
    ).toBe("team-config/lark");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Escape aborts a pending Add Skills observation before it opens a selection", async () => {
  let aborts = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          discoverSkills: () =>
            Effect.onInterrupt(Effect.never, () =>
              Effect.sync(() => {
                aborts++;
              }),
            ),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await openSourceCommand(setup, "add-skills");
    await setup.renderOnce();
    await awaitParsedEscape(setup);
    await setup.waitFor(() => aborts === 1);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Open Config and Open Config Source route to their exact selected owner rows", async () => {
  const direct = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(workspaceProjection())} exit={() => {}} />
    ),
    {
      width: 120,
      height: 40,
    },
  );
  try {
    await populated(direct, "sources");
    await openSourceCommand(direct, "open-config");
    await direct.waitFor(
      () =>
        (
          direct.renderer.root.findDescendantById("config-source-browser") as SelectRenderable
        )?.getSelectedOption()?.value === "team-main",
    );
    expect(
      (direct.renderer.root.findDescendantById("config-source-browser") as SelectRenderable)
        .getSelectedOption()
        ?.name.trimEnd(),
    ).toBe("team-main");
  } finally {
    direct.renderer.destroy();
  }
  const contributed = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(workspaceProjection())} exit={() => {}} />
    ),
    {
      width: 120,
      height: 40,
    },
  );
  try {
    await populated(contributed, "sources");
    contributed.mockInput.pressArrow("down");
    await openSourceCommand(contributed, "open-config-source");
    await contributed.waitFor(
      () =>
        (
          contributed.renderer.root.findDescendantById(
            "config-config-source-browser",
          ) as SelectRenderable
        )?.getSelectedOption()?.value === "/configSources/team-config",
    );
  } finally {
    contributed.renderer.destroy();
  }
});
test("RENDER blocked impact repair select opens the exact Rebind repair form", async () => {
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          previewSourceRemoval: () =>
            Effect.succeed({
              value: {
                kind: "source-removal",
                source: "team-main",
                owner: directOwner,
                installed: [{ source: "team-main", path: "review" }],
                repairs: [
                  {
                    address: { source: "team-main", path: "review" },
                    actions: ["rebind", "uninstall"],
                  },
                ],
                blockers: [
                  {
                    reason: "installed",
                    address: { source: "team-main", path: "review" },
                  },
                ],
                allowed: false,
              },
              diagnostics: [],
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await openSourceCommand(setup, "remove-source");
    await setup.waitForFrame((frame) => frame.includes("Removal is blocked"));
    await activateControl(setup, "source-removal-repair-0-rebind");
    await setup.waitForFrame(
      (frame) =>
        frame.includes("Change Source") &&
        frame.includes("Current Skill: team-main/review") &&
        frame.includes("Skill path in new Source"),
    );
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("rebind-source-choice");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER source-removal uninstall repair executes then restores the same parent review", async () => {
  let previews = 0;
  let uninstalls = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(repairProjection(), {
          previewSourceRemoval: () =>
            Effect.succeed({
              value: blockedSourceRemoval(),
              diagnostics: [],
            }),
          previewUninstall: (request) =>
            Effect.suspend(() => {
              previews++;
              return Effect.succeed({
                value: {
                  kind: "uninstall" as const,
                  installed: request.paths.map((path) => ({
                    source: request.source,
                    path,
                  })),
                  directMemberships: [],
                  disappearingSelectors: [],
                  retainedSelectors: [],
                  blockers: [],
                  allowed: true,
                },
                diagnostics: [],
              });
            }),
          uninstallSkills: () =>
            Effect.suspend(() => {
              uninstalls++;
              return Effect.succeed({ value: undefined, diagnostics: [] });
            }),
          getWorkspace: () => Effect.succeed({ value: repairProjection(), diagnostics: [] }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openSourceRemoval(setup);
    await activateControl(setup, "source-removal-repair-0-uninstall");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-review-cancel",
    );
    await activateControl(setup, "installed-skill-review-confirm");
    await setup.waitFor(() => uninstalls === 1);
    await setup.waitForFrame((frame) => frame.includes("Removal is blocked by installed Skills"));
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("source-removal-choice");
    expect(setup.captureCharFrame()).toContain("team-main/review");
    expect(previews).toBe(1);
    expect(uninstalls).toBe(1);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER dismissed repair preview ignores an abort-ignoring success and closes its exact session", async () => {
  let aborts = 0;
  const pending = deferred<Effect.Success<ReturnType<TuiCore["previewUninstall"]>>>();
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(repairProjection(), {
          previewSourceRemoval: () =>
            Effect.succeed({
              value: blockedSourceRemoval(),
              diagnostics: [],
            }),
          previewUninstall: () =>
            // Abort-ignoring provider: interruption is unrecoverable inside
            // interruptible regions, so the conversion sits behind an
            // uninterruptible boundary. The interruptible wait is where the
            // cancellation lands — its abort signal counts the cancellation —
            // and the uninterruptible remainder waits for the pending release,
            // whose late success the interruption already requested dominates.
            Effect.uninterruptible(
              Effect.interruptible(
                Effect.callback<Effect.Success<ReturnType<TuiCore["previewUninstall"]>>>(
                  (resume, signal) => {
                    signal.addEventListener("abort", () => {
                      aborts++;
                    });
                    void pending.promise.then((value) => resume(Effect.succeed(value)));
                  },
                ),
              ).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterrupts(cause)
                    ? Effect.callback<Effect.Success<ReturnType<TuiCore["previewUninstall"]>>>(
                        (resume) => {
                          void pending.promise.then((value) => resume(Effect.succeed(value)));
                        },
                      ).pipe(Effect.flatMap(() => Effect.interrupt))
                    : Effect.failCause(cause),
                ),
              ),
            ),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openSourceRemoval(setup);
    await activateControl(setup, "source-removal-repair-0-uninstall");
    await setup.waitForFrame((frame) => frame.includes("Reviewing impact"));
    await awaitParsedEscape(setup);
    await setup.waitForFrame((frame) => frame.includes("Cancelling preview"));
    pending.resolve({
      value: {
        kind: "uninstall",
        installed: [{ source: "team-main", path: "review" }],
        directMemberships: [],
        disappearingSelectors: [],
        retainedSelectors: [],
        blockers: [],
        allowed: true,
      },
      diagnostics: [],
    });
    await setup.waitForFrame(
      (frame) => frame.includes("team-main") && !frame.includes("Uninstall Skill"),
    );
    expect(aborts).toBe(1);
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("source-browser");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER source-removal rebind repair executes then restores the same parent review", async () => {
  let rebinds = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(repairProjection(), {
          previewSourceRemoval: () =>
            Effect.succeed({
              value: blockedSourceRemoval(),
              diagnostics: [],
            }),
          previewRebind: (request) =>
            Effect.succeed({
              value: {
                kind: "rebind" as const,
                address: { source: request.source, path: request.path },
                owner: request.owner,
                ownerPath: request.ownerPath ?? request.path,
                proof: "proven" as const,
                scope: "captured-workspace" as const,
                limitation: "External projects are not inspected",
                baseline: "fixture-baseline",
                directMemberships: [],
                blockers: [],
                allowed: true,
              },
              diagnostics: [],
            }),
          rebindSkill: () =>
            Effect.suspend(() => {
              rebinds++;
              return Effect.succeed({ value: undefined, diagnostics: [] });
            }),
          getWorkspace: () => Effect.succeed({ value: repairProjection(), diagnostics: [] }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openSourceRemoval(setup);
    await activateControl(setup, "source-removal-repair-0-rebind");
    await setup.renderOnce();
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "rebind-source-choice",
    );
    await awaitParsedEnter(setup);
    await focusLive(setup, "rebind-owner-path");
    await setup.mockInput.typeText("alt/review");
    await activateControl(setup, "rebind-preview");
    await setup.waitForFrame(
      (frame) =>
        frame.includes("Rebind Skill") &&
        !!setup.renderer.root.findDescendantById("installed-skill-review-cancel"),
    );
    await activateControl(setup, "installed-skill-review-confirm");
    await setup.waitForFrame((frame) => frame.includes("Removal is blocked by installed Skills"));
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("source-removal-choice");
    expect(setup.captureCharFrame()).toContain("team-main/review");
    expect(rebinds).toBe(1);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER failed repair preview returns to its source-removal parent and an empty re-review closes only that session", async () => {
  let sourceReviews = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(repairProjection(), {
          previewSourceRemoval: () =>
            Effect.suspend(() => {
              sourceReviews++;
              return Effect.succeed({ value: blockedSourceRemoval(), diagnostics: [] });
            }),
          previewUninstall: () =>
            Effect.suspend(() => {
              return Effect.fail(new WriteFailed({ message: "preview failed" }));
            }),
          uninstallSkills: () => Effect.succeed({ value: undefined, diagnostics: [] }),
          getWorkspace: () => Effect.succeed({ value: repairProjection(), diagnostics: [] }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openSourceRemoval(setup);
    await activateControl(setup, "source-removal-repair-0-uninstall");
    await setup.waitForFrame((frame) => frame.includes("Removal is blocked by installed Skills"));
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("source-removal-choice");
    expect(setup.captureCharFrame()).toContain("Removal is blocked by installed Skills");
    expect(setup.captureCharFrame()).toContain("WRITE_FAILED: preview failed");
    expect(sourceReviews).toBe(1);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER failed uninstall repair restores its child review and physical Cancel closes that exact repair session", async () => {
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(repairProjection(), {
          previewSourceRemoval: () =>
            Effect.succeed({
              value: blockedSourceRemoval(),
              diagnostics: [],
            }),
          previewUninstall: (request) =>
            Effect.succeed({
              value: {
                kind: "uninstall" as const,
                installed: request.paths.map((path) => ({
                  source: request.source,
                  path,
                })),
                directMemberships: [],
                disappearingSelectors: [],
                retainedSelectors: [],
                blockers: [],
                allowed: true,
              },
              diagnostics: [],
            }),
          uninstallSkills: () =>
            Effect.suspend(() => {
              return Effect.fail(new WriteFailed({ message: "repair failed" }));
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openSourceRemoval(setup);
    await activateControl(setup, "source-removal-repair-0-uninstall");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-review-cancel",
    );
    await activateControl(setup, "installed-skill-review-confirm");
    await setup.waitForFrame((frame) => frame.includes("WRITE_FAILED: repair failed"));
    await activateControl(setup, "installed-skill-review-cancel");
    await setup.waitForFrame(
      (frame) => frame.includes("team-main") && !frame.includes("Uninstall Skill"),
    );
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("source-browser");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER empty parent re-review closes after a completed uninstall repair", async () => {
  let sourceReviews = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(repairProjection(), {
          previewSourceRemoval: () =>
            Effect.suspend(() => {
              sourceReviews++;
              if (sourceReviews === 1)
                return Effect.succeed({ value: blockedSourceRemoval(), diagnostics: [] });
              return Effect.fail(new WriteFailed({ message: "parent unavailable" }));
            }),
          previewUninstall: (request) =>
            Effect.succeed({
              value: {
                kind: "uninstall" as const,
                installed: request.paths.map((path) => ({
                  source: request.source,
                  path,
                })),
                directMemberships: [],
                disappearingSelectors: [],
                retainedSelectors: [],
                blockers: [],
                allowed: true,
              },
              diagnostics: [],
            }),
          uninstallSkills: () => Effect.succeed({ value: undefined, diagnostics: [] }),
          getWorkspace: () => Effect.succeed({ value: repairProjection(), diagnostics: [] }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openSourceRemoval(setup);
    await activateControl(setup, "source-removal-repair-0-uninstall");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-review-cancel",
    );
    await activateControl(setup, "installed-skill-review-confirm");
    await setup.waitFor(() => sourceReviews === 2);
    await setup.waitForFrame(
      (frame) => frame.includes("team-main") && !frame.includes("Remove Source: impact review"),
    );
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("source-browser");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER physical child Cancel waits for parent re-review to settle before reopening Actions", async () => {
  let sourceReviews = 0;
  let resolveRereview: (() => void) | undefined;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(repairProjection(), {
          previewSourceRemoval: () =>
            Effect.suspend(() => {
              sourceReviews++;
              if (sourceReviews === 1)
                return Effect.succeed({
                  value: blockedSourceRemoval(),
                  diagnostics: [],
                });
              return Effect.callback((resume) => {
                resolveRereview = () =>
                  resume(Effect.succeed({ value: blockedSourceRemoval(), diagnostics: [] }));
              });
            }),
          previewUninstall: (request) =>
            Effect.succeed({
              value: {
                kind: "uninstall" as const,
                installed: request.paths.map((path) => ({
                  source: request.source,
                  path,
                })),
                directMemberships: [],
                disappearingSelectors: [],
                retainedSelectors: [],
                blockers: [],
                allowed: true,
              },
              diagnostics: [],
            }),
          uninstallSkills: () => Effect.succeed({ value: undefined, diagnostics: [] }),
          getWorkspace: () => Effect.succeed({ value: repairProjection(), diagnostics: [] }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openSourceRemoval(setup);
    await activateControl(setup, "source-removal-repair-0-uninstall");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-review-cancel",
    );
    await activateControl(setup, "installed-skill-review-confirm");
    await setup.waitFor(() => sourceReviews === 2);
    await activateControl(setup, "installed-skill-review-cancel");
    resolveRereview!();
    await setup.waitFor(
      () => !setup.renderer.root.findDescendantById("installed-skill-review-cancel"),
    );
    setup.mockInput.pressKey("p", { ctrl: true });
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "palette-choices");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Actions");
    expect(setup.captureCharFrame()).not.toContain("Remove Source: impact review");
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("palette-choices");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Palette routes its Project destination and omits contributed removal", async () => {
  const setup = await testRender(
    () => (
      <App {...testCoreRuntime()} core={directSourceCore(workspaceProjection())} exit={() => {}} />
    ),
    {
      width: 120,
      height: 40,
    },
  );
  try {
    await populated(setup, "sources");
    await navigateProjectSettings(setup);
    await openSettingsCategory(setup, "sources");
    await setup.waitFor(
      () =>
        (
          setup.renderer.root.findDescendantById("config-source-browser") as SelectRenderable
        )?.getSelectedOption()?.value === "team-main",
    );
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER normal Ctrl+C exits exactly once", async () => {
  let exits = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection())}
        exit={() => exits++}
      />
    ),
    {
      width: 120,
      height: 40,
    },
  );
  try {
    await populated(setup, "sources");
    setup.mockInput.pressCtrlC();
    setup.mockInput.pressCtrlC();
    expect(exits).toBe(1);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER modal Ctrl+C follows Escape dismissal without exiting", async () => {
  let exits = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection())}
        exit={() => exits++}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    setup.mockInput.pressKey("p", { ctrl: true });
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "palette-choices");
    setup.mockInput.pressCtrlC();
    await setup.waitFor(() => !setup.renderer.root.findDescendantById("palette-choices"));
    expect(exits).toBe(0);
    expect(setup.renderer.currentFocusedRenderable?.id).not.toBe("palette-choices");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Escape cancels a pending preview exactly once and late preview success cannot reopen confirmation", async () => {
  let aborts = 0;
  let resolvePreview:
    | ((value: {
        readonly value: {
          readonly kind: "source-removal";
          readonly source: string;
          readonly owner: typeof directOwner;
          readonly installed: [];
          readonly repairs: [];
          readonly blockers: [];
          readonly allowed: true;
        };
        readonly diagnostics: [];
      }) => void)
    | undefined;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          previewSourceRemoval: () =>
            Effect.onInterrupt(
              Effect.callback((resume) => {
                resolvePreview = (value) => resume(Effect.succeed(value));
              }),
              () =>
                Effect.sync(() => {
                  aborts++;
                }),
            ),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await openSourceCommand(setup, "remove-source");
    await setup.waitForFrame((frame) => frame.includes("Reviewing Source removal impact"));
    await Promise.resolve();
    await setup.renderOnce();
    await awaitParsedEscape(setup);
    await setup.renderOnce();
    resolvePreview!({
      value: {
        kind: "source-removal",
        source: "team-main",
        owner: directOwner,
        installed: [],
        repairs: [],
        blockers: [],
        allowed: true,
      },
      diagnostics: [],
    });
    await setup.renderOnce();
    expect(aborts).toBe(1);
    expect(setup.captureCharFrame()).not.toContain("Remove this direct Source declaration?");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER collection removal preview failure closes the session and permits retry", async () => {
  let previews = 0;
  const projection = collectionProjection();
  const baseCore = directSourceCore(projection);
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={{
          ...baseCore,
          previewCollectionRemoval: () =>
            Effect.suspend(() => {
              previews++;
              // Legacy rejections were untyped internal failures; the operation's
              // own validation failure is the typed approximation that keeps the
              // same message.
              return Effect.fail(new InvalidArgument({ message: "preview failed" }));
            }),
        }}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "collections");
    await focusCollection(setup);
    setup.mockInput.pressKey("P", { ctrl: true });
    await activatePaletteCommand(setup, "remove-collection");
    await setup.waitFor(() => previews === 1);
    await activateControl(setup, "process-error-details");
    await setup.waitForFrame((frame) => frame.includes("INVALID_ARGUMENT: preview failed"));
    await activateControl(setup, "diagnostic-log-close");
    expect(setup.captureCharFrame()).not.toContain("Remove Collection");
    setup.mockInput.pressKey("P", { ctrl: true });
    await activatePaletteCommand(setup, "remove-collection");
    await setup.waitFor(() => previews === 2);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER allowed removal confirms once, refreshes once, and reselects the nearest Source", async () => {
  let removes = 0;
  let gets = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          removeSource: () =>
            Effect.suspend(() => {
              removes++;
              return Effect.succeed({ value: undefined, diagnostics: [] });
            }),
          getWorkspace: () =>
            Effect.succeed({
              value:
                ++gets === 1
                  ? workspaceProjection()
                  : workspaceProjection({ includeDirect: false }),
              diagnostics: [],
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await openSourceCommand(setup, "remove-source");
    await setup.waitForFrame((frame) => frame.includes("Remove this direct Source declaration?"));
    await activateControl(setup, "source-removal-confirm");
    await setup.waitForFrame(
      (frame) =>
        frame.includes("team-config/lark") &&
        !frame.includes("Remove this direct Source declaration?"),
    );
    expect(removes).toBe(1);
    expect(gets).toBe(2);
  } finally {
    setup.renderer.destroy();
  }
});
test.each([120, 43])(
  "RENDER preview failure exposes its full error and permits retry at width %i",
  async (width) => {
    let previews = 0;
    let removes = 0;
    const setup = await testRender(
      () => (
        <App
          {...testCoreRuntime()}
          core={directSourceCore(workspaceProjection(), {
            previewSourceRemoval: () =>
              Effect.suspend(() => {
                previews++;
                if (previews === 1)
                  return Effect.fail(new WriteFailed({ message: "preview disk full" }));
                return Effect.succeed({
                  value: {
                    kind: "source-removal",
                    source: "team-main",
                    owner: directOwner,
                    installed: [],
                    repairs: [],
                    blockers: [],
                    allowed: true,
                  },
                  diagnostics: [],
                });
              }),
            removeSource: () =>
              Effect.suspend(() => {
                removes++;
                return Effect.succeed({ value: undefined, diagnostics: [] });
              }),
          })}
          exit={() => {}}
        />
      ),
      { width, height: 24 },
    );
    try {
      await populated(setup, "sources");
      await openSourceCommand(setup, "remove-source");
      await activateControl(setup, "process-error-details");
      await setup.waitForFrame(
        (frame) =>
          frame.includes("WRITE_FAILED: preview disk full") &&
          !frame.includes("Reviewing Source removal impact"),
      );
      await activateControl(setup, "diagnostic-log-close");
      expect(setup.renderer.currentFocusedRenderable?.id).toBe("process-error-details");
      await openSourceCommand(setup, "remove-source");
      await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-removal-confirm"));
      await setup.waitForFrame((frame) => frame.includes("declaration?"));
      expect(setup.captureCharFrame()).not.toContain("preview disk full");
      expect(removes).toBe(0);
      expect(previews).toBe(2);
    } finally {
      setup.renderer.destroy();
    }
  },
);
test("RENDER preview owner mismatch closes the preview, exposes TRANSACTION_CONFLICT, and permits retry", async () => {
  let previews = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          previewSourceRemoval: () =>
            Effect.suspend(() => {
              previews++;
              return Effect.succeed({
                value: {
                  kind: "source-removal",
                  source: "team-main",
                  owner:
                    previews === 1 ? { ...directOwner, pointer: "/sources/other" } : directOwner,
                  installed: [],
                  repairs: [],
                  blockers: [],
                  allowed: true,
                },
                diagnostics: [],
              });
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await openSourceCommand(setup, "remove-source");
    await activateControl(setup, "process-error-details");
    await setup.waitForFrame(
      (frame) =>
        frame.includes("TRANSACTION_CONFLICT") &&
        !frame.includes("Reviewing Source removal impact"),
    );
    await activateControl(setup, "diagnostic-log-close");
    await openSourceCommand(setup, "remove-source");
    await setup.waitForFrame((frame) => frame.includes("Remove this direct Source declaration?"));
    expect(previews).toBe(2);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER duplicate confirm while removal is pending is inert until one refresh settles", async () => {
  let removes = 0;
  let gets = 0;
  let settleRemove: (() => void) | undefined;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          removeSource: () =>
            Effect.callback((resume) => {
              removes++;
              settleRemove = () => resume(Effect.succeed({ value: undefined, diagnostics: [] }));
            }),
          getWorkspace: () =>
            Effect.succeed({
              value:
                ++gets === 1
                  ? workspaceProjection()
                  : workspaceProjection({ includeDirect: false }),
              diagnostics: [],
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await openSourceCommand(setup, "remove-source");
    await setup.waitForFrame((frame) => frame.includes("Remove this direct Source declaration?"));
    await activateControl(setup, "source-removal-confirm");
    await setup.waitFor(() => removes === 1);
    await setup.renderOnce();
    await awaitParsedEnter(setup);
    expect(removes).toBe(1);
    settleRemove!();
    await setup.waitForFrame(
      (frame) =>
        frame.includes("team-config/lark") &&
        !frame.includes("Remove this direct Source declaration?"),
    );
    expect(gets).toBe(2);
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER Source removal execution failure restores its review and dismissal closes it", async () => {
  let removals = 0;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          removeSource: () =>
            Effect.suspend(() => {
              removals++;
              // Legacy rejections were untyped internal failures; the publish
              // failure the operation genuinely raises is the typed approximation
              // that keeps the same message.
              return Effect.fail(new WriteFailed({ message: "write denied" }));
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await openSourceCommand(setup, "remove-source");
    await setup.waitForFrame((frame) => frame.includes("Remove this direct Source declaration?"));
    await activateControl(setup, "source-removal-confirm");
    await setup.waitForFrame((frame) => frame.includes("WRITE_FAILED: write denied"));
    expect(removals).toBe(1);
    expect(setup.captureCharFrame()).toContain("Remove this direct Source declaration?");
    await awaitParsedEscape(setup);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Remove this direct Source declaration?");
  } finally {
    setup.renderer.destroy();
  }
});
test("RENDER cancelled Source preview settles without confirmation before reopening Actions", async () => {
  let resolvePreview: (() => void) | undefined;
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(workspaceProjection(), {
          previewSourceRemoval: () =>
            Effect.callback((resume) => {
              resolvePreview = () =>
                resume(
                  Effect.succeed({
                    value: {
                      kind: "source-removal",
                      source: "team-main",
                      owner: directOwner,
                      installed: [],
                      repairs: [],
                      blockers: [],
                      allowed: true,
                    },
                    diagnostics: [],
                  }),
                );
            }),
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await populated(setup, "sources");
    await activatePaletteCommand(setup, "remove-source");
    await setup.waitForFrame((frame) => frame.includes("Reviewing Source removal impact"));
    await awaitParsedEscape(setup);
    resolvePreview!();
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-browser"));
    setup.mockInput.pressKey("p", { ctrl: true });
    await setup.waitForFrame((frame) => frame.includes("Actions"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Actions");
    expect(setup.renderer.currentFocusedRenderable?.id).toBe("palette-choices");
  } finally {
    setup.renderer.destroy();
  }
});
import { openSettingsCategory } from "./settings-test-controls";
import { Cause, Effect } from "effect";
import { testCoreRuntime } from "./test-core-runtime";

import { expect, test } from "bun:test";
import {
  InputRenderable,
  ScrollBoxRenderable,
  SelectRenderable,
  TextBufferRenderable,
  TextRenderable,
} from "@opentui/core";
import { testRender } from "@opentui/solid";
import { Effect } from "effect";
import { App } from "../src/app";
import type { ConfigLevel, WorkspaceView, OperationResult } from "@skctl/core";
import { directSourceCore } from "./direct-source.fixture";
import type { TuiCore } from "../src/session";
import {
  enterInstalledAddress,
  enterReaderDetailsRelationship,
  focusLive,
  live,
  openAllInstalledSkills,
  openInstallation,
  enterLive,
  parsedEnter,
  parsedEscape,
  selectedReaderTab,
} from "./reader-test-controls";
import { testCoreRuntime } from "./test-core-runtime";
const address = { source: "team-main", path: "guide" };
const projectOwner = {
  level: "project" as const,
  file: "/workspace/skctl/skctl.jsonc",
  pointer: "/collections/engineering",
};
const globalOwner = {
  level: "global" as const,
  file: "/home/user/.config/skctl.jsonc",
  pointer: "/collections/engineering",
};
function projection(): WorkspaceView {
  const source = {
    id: "team-main",
    kind: "github" as const,
    origin: "https://github.com/acme/main",
    root: "skills",
    ref: "main",
    provenance: { level: "project" as const },
    selectors: [],
  };
  return {
    project: { root: "/workspace/skctl", resolution: "explicit" },
    configs: [
      {
        level: "global",
        file: { status: "valid", file: globalOwner.file },
        direct: {
          sources: [],
          configSources: [],
          collections: [{ id: "engineering", owner: globalOwner }],
          collectionUse: [],
          integrations: [],
        },
        contributed: { sources: [], collections: [] },
      },
      {
        level: "project",
        file: { status: "valid", file: projectOwner.file },
        direct: {
          sources: [{ ...source, ref: { id: "team-main", owner: projectOwner } }],
          configSources: [],
          collections: [{ id: "engineering", owner: projectOwner }],
          collectionUse: [],
          integrations: [],
        },
        contributed: { sources: [], collections: ["contributed"] },
      },
    ],
    effective: {
      status: "complete",
      sources: [source],
      collections: ["engineering", "contributed", "derived"],
      use: [],
      useEntries: { collections: [], skills: [] },
      managed: false,
      collectionsView: [
        {
          id: "engineering",
          declared: [globalOwner, projectOwner],
          repository: { derived: false, producers: [] },
          members: [],
          references: [],
          links: [],
        },
        {
          id: "contributed",
          declared: [],
          repository: { derived: false, producers: [] },
          members: [],
          references: [],
          links: [],
        },
        {
          id: "derived",
          declared: [],
          repository: { derived: true, producers: [address] },
          members: [],
          references: [],
          links: [],
        },
      ],
      agent: { status: "unavailable", integration: [], use: [], reasons: [], catalog: [] },
    },
    installedSkills: [
      {
        address,
        name: "guide",
        description: "Guide",
        owner: { source: "team-main", health: "healthy", relevantRemoteRevision: "abcdef" },
        source,
        collections: [],
        selectors: [],
        selectorViews: { status: "unavailable" },
        aliases: [],
        problems: [],
      },
    ],
    diagnostics: [],
  };
}
const result = <T,>(value: T): OperationResult<T> => ({ value, diagnostics: [] });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}
function renderableText(node: { getChildren(): readonly unknown[] }): string {
  return node
    .getChildren()
    .flatMap((child) =>
      child instanceof TextBufferRenderable || child instanceof TextRenderable
        ? [child.plainText]
        : child && typeof child === "object" && "getChildren" in child
          ? renderableText(
              child as {
                getChildren(): readonly unknown[];
              },
            )
          : [],
    )
    .join("\n");
}
function membershipConfiguration<L extends ConfigLevel>(
  base: Pick<
    TuiCore,
    | "inspectCollection"
    | "createCollection"
    | "removeCollection"
    | "addMember"
    | "removeMember"
    | "editMembers"
    | "importMembers"
    | "addReference"
    | "removeReference"
    | "setLink"
    | "previewAddToCollection"
    | "previewMembershipRemoval"
    | "previewMembershipBatch"
    | "previewImport"
    | "previewAddReference"
    | "previewRemoveReference"
    | "previewLinkChange"
    | "previewCollectionRemoval"
  >,
  owner: {
    readonly level: L;
    readonly file: string;
    readonly pointer: string;
  },
  changes: unknown[],
  previews: unknown[],
  writing: ReturnType<
    typeof deferred<
      OperationResult<{
        readonly level: L;
        readonly file: string;
        readonly changed: true;
      }>
    >
  >,
): Pick<
  TuiCore,
  | "inspectCollection"
  | "createCollection"
  | "removeCollection"
  | "addMember"
  | "removeMember"
  | "editMembers"
  | "importMembers"
  | "addReference"
  | "removeReference"
  | "setLink"
  | "previewAddToCollection"
  | "previewMembershipRemoval"
  | "previewMembershipBatch"
  | "previewImport"
  | "previewAddReference"
  | "previewRemoveReference"
  | "previewLinkChange"
  | "previewCollectionRemoval"
> {
  return {
    ...base,
    previewMembershipBatch: (request) =>
      Effect.suspend(() => {
        previews.push(request);
        return Effect.succeed(
          result({
            kind: "membership-batch" as const,
            collection: request.collection,
            decision: { kind: "direct" as const, owner },
            additions: request.additions,
            removals: request.removals,
            affected: [],
            blockers: [],
            effectful: true,
            allowed: true,
          }),
        );
      }),
    previewAddToCollection: (request) =>
      Effect.suspend(() => {
        previews.push(request);
        return Effect.succeed(
          result({
            kind: "add-to-collection" as const,
            collection: request.collection,
            address: request.address,
            decision: { kind: "direct" as const, owner },
            intent: {
              owner,
              stableEntryName: request.name,
              address: request.address,
            },
            existing: [],
            blockers: [],
            allowed: true,
          }),
        );
      }),
    editMembers: (request) =>
      Effect.suspend(() => {
        changes.push({ method: "editMembers", request });
        return Effect.promise(() => writing.promise);
      }),
  };
}
function contributedProjection(): WorkspaceView {
  const base = projection();
  if (base.effective.status !== "complete") throw new Error("Missing effective Collections");
  const configSourceOwner = {
    level: "global" as const,
    file: "/home/user/.config/skctl.jsonc",
    pointer: "/configSources/team-config",
  };
  const source = {
    id: "team-config/lark",
    kind: "github" as const,
    origin: "https://github.com/acme/lark",
    root: "skills",
    ref: "main",
    provenance: { level: "global" as const },
    contribution: {
      configSource: configSourceOwner,
      declaration: { level: "global" as const, pointer: "/sources/lark" },
    },
    selectors: [],
  };
  const collectionOwner = {
    level: "global" as const,
    file: configSourceOwner.file,
    pointer: "/collections/contributed",
    contribution: {
      configSource: configSourceOwner,
      declaration: { level: "global" as const, pointer: "/collections/contributed" },
    },
  };
  return {
    ...base,
    configs: base.configs.map((config) =>
      config.level === "global"
        ? {
            ...config,
            direct: {
              ...config.direct,
              configSources: [
                {
                  id: "team-config",
                  owner: configSourceOwner,
                  binding: {
                    kind: "github" as const,
                    origin: "https://github.com/acme/config",
                    root: ".",
                    ref: "main",
                  },
                  adoption: { status: "adopted" as const, commit: "abc123" },
                  contributed: {
                    sources: [source],
                    collections: [{ id: "contributed", owner: collectionOwner }],
                  },
                },
              ],
            },
          }
        : {
            ...config,
            contributed: { ...config.contributed, sources: [source], collections: ["contributed"] },
          },
    ),
    effective: {
      ...base.effective,
      sources: [source],
      collections: ["engineering", "contributed"],
      collectionsView: base.effective.collectionsView.map((collection) =>
        collection.id === "contributed"
          ? { ...collection, declared: [collectionOwner] }
          : collection,
      ),
    },
    installedSkills: [
      {
        ...base.installedSkills[0]!,
        address: { source: "team-config/lark", path: "guide" },
        owner: { source: "team-config/lark", health: "healthy", relevantRemoteRevision: "abcdef" },
        source,
      },
    ],
  };
}
function contributedAgentProjection(): WorkspaceView {
  const base = contributedProjection();
  if (base.effective.status !== "complete") throw new Error("Missing effective Collections");
  const owner = base.effective.collectionsView.find((collection) => collection.id === "contributed")
    ?.declared[0];
  if (!owner) throw new Error("Missing contributed Collection owner");
  return {
    ...base,
    installedSkills: [
      {
        ...base.installedSkills[0]!,
        collections: [
          {
            id: "contributed",
            entry: "guide",
            paths: [
              {
                kind: "direct" as const,
                collection: "contributed",
                entryName: "guide",
                owner,
              },
              {
                kind: "via-link" as const,
                links: [{ collection: "shared", linkedCollection: "contributed", owner }],
              },
            ],
          },
        ],
        selectors: ["contributed:guide"],
        selectorViews: {
          status: "complete" as const,
          values: [
            {
              selector: "contributed:guide",
              collection: "contributed",
              entry: "guide",
              paths: [
                {
                  kind: "direct" as const,
                  collection: "contributed",
                  entryName: "guide",
                  owner,
                },
                {
                  kind: "via-link" as const,
                  links: [{ collection: "shared", linkedCollection: "contributed", owner }],
                },
              ],
              useOwners: [],
            },
          ],
        },
      },
    ],
  };
}
function localContributedProjection(): WorkspaceView {
  const base = projection();
  const configSourceOwner = {
    level: "project" as const,
    file: "/workspace/skctl/skctl.jsonc",
    pointer: "/configSources/local-team",
  };
  const source = {
    id: "local-team/lark",
    kind: "local" as const,
    origin: "/workspace/shared-skills",
    root: "skills",
    provenance: { level: "project" as const },
    contribution: {
      configSource: configSourceOwner,
      declaration: {
        level: "local" as const,
        file: "/workspace/shared-skills/skctl.jsonc",
        pointer: "/sources/lark",
        namespace: "local-team",
      },
    },
    selectors: [],
  };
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
                  id: "local-team",
                  owner: configSourceOwner,
                  binding: { kind: "local" as const, path: "/workspace/shared-skills", root: "." },
                  adoption: { status: "live" as const },
                  contributed: { sources: [source], collections: [] },
                },
              ],
            },
            contributed: { ...config.contributed, sources: [source] },
          }
        : config,
    ),
    effective: { ...base.effective, sources: [source] },
    installedSkills: [
      {
        ...base.installedSkills[0]!,
        address: { source: "local-team/lark", path: "guide" },
        owner: {
          source: "local-team/lark",
          health: "healthy",
          relevantLocalRoot: "/workspace/shared-skills/skills/guide",
        },
        source,
      },
    ],
  };
}
async function openDetailsActions(
  setup: Awaited<ReturnType<typeof testRender>>,
  focusAction = true,
  expectedAddress = address,
) {
  await openAllInstalledSkills(setup);
  await enterInstalledAddress(setup, expectedAddress);
  await openInstallation(setup);
  await setup.waitFor(
    () => !!setup.renderer.root.findDescendantById("reader-details-action-skill-add-to-collection"),
  );
  if (focusAction) await focusLive(setup, "reader-details-action-skill-add-to-collection");
}

test.each([120, 43])(
  "Reader exposes current-Skill Collection action without opening Details at %i columns",
  async (width) => {
    const snapshot = projection();
    const other = {
      ...snapshot.installedSkills[0]!,
      address: { source: address.source, path: "other" },
      name: "other",
    };
    const setup = await testRender(
      () => (
        <App
          {...testCoreRuntime()}
          core={directSourceCore({
            ...snapshot,
            installedSkills: [...snapshot.installedSkills, other],
          })}
          exit={() => {}}
        />
      ),
      { width, height: 24 },
    );
    try {
      await openAllInstalledSkills(setup);
      await focusLive(setup, "installed-skill-browser");
      setup.mockInput.pressArrow("down");
      await setup.flush();
      await setup.mockInput.typeText(" ");
      await setup.flush();
      await enterInstalledAddress(setup, address);
      await setup.waitFor(
        () =>
          !!setup.renderer.root.findDescendantById("reader-details-action-skill-add-to-collection"),
      );
      expect(selectedReaderTab(setup)).toBe(0);
      const action = live(setup, "reader-details-action-skill-add-to-collection");
      expect(action.screenY + action.height).toBeLessThanOrEqual(24);
      await focusLive(setup, action.id);
      await parsedEnter(setup);
      await chooseCollection(setup, 0);
      await setup.waitFor(() => !!setup.renderer.root.findDescendantById("installed-skill-name-0"));
      expect((live(setup, "installed-skill-name-0") as InputRenderable).value).toBe("guide");
      expect(!!setup.renderer.root.findDescendantById("installed-skill-name-1")).toBe(false);
    } finally {
      setup.renderer.destroy();
    }
  },
);
async function chooseCollection(setup: Awaited<ReturnType<typeof testRender>>, count: number) {
  await focusLive(setup, "collection-handoff-choice");
  await parsedEnter(setup);
  if (setup.renderer.root.findDescendantById("collection-handoff-owner")) {
    const owners = (await focusLive(setup, "collection-handoff-owner")) as SelectRenderable;
    owners.setSelectedIndex(count);
    await parsedEnter(setup);
  }
}
async function openRelationships(
  setup: Awaited<ReturnType<typeof testRender>>,
  value: string,
  expectedAddress = address,
) {
  await openAllInstalledSkills(setup);
  await enterInstalledAddress(setup, expectedAddress);
  await openInstallation(setup);
  await enterReaderDetailsRelationship(setup, value);
}
async function returnToReaderDetails(
  setup: Awaited<ReturnType<typeof testRender>>,
  expectedAddress = address,
) {
  await parsedEscape(setup);
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable?.id === "reader-more");
  await openInstallation(setup);
  expect(renderableText(live(setup, "reader-details-summary"))).toContain(
    `Source: ${expectedAddress.source}`,
  );
  expect(renderableText(live(setup, "reader-details-summary"))).toContain(
    `Path: ${expectedAddress.path}`,
  );
}
test("Details Add to collection previews Core-authorized membership and commits the first direct owner once", async () => {
  const changes: unknown[] = [];
  const previews: Parameters<TuiCore["previewMembershipBatch"]>[0][] = [];
  const writing = deferred<
    OperationResult<{
      readonly level: "global";
      readonly file: string;
      readonly changed: true;
    }>
  >();
  const base = directSourceCore(projection());
  const core = {
    ...base,
    getWorkspace: () => Effect.succeed(result(projection())),
    ...membershipConfiguration(base, globalOwner, changes, previews, writing),
  };
  const setup = await testRender(() => <App {...testCoreRuntime()} core={core} exit={() => {}} />, {
    width: 120,
    height: 40,
  });
  try {
    await openDetailsActions(setup, false);
    await focusLive(setup, "reader-details-action-skill-add-to-collection");
    expect(setup.renderer.currentFocusedRenderable?.id).toBe(
      "reader-details-action-skill-add-to-collection",
    );
    await parsedEnter(setup);
    await setup.waitForFrame(
      () => !!setup.renderer.root.findDescendantById("collection-handoff-choice"),
    );
    const chooser = setup.renderer.root.findDescendantById("collection-handoff-choice") as
      | SelectRenderable
      | undefined;
    expect(chooser?.getSelectedIndex()).toBe(0);
    await chooseCollection(setup, 0);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("installed-skill-name-0"));
    expect(setup.renderer.root.findDescendantById("installed-skill-choice-submit")).toBeDefined();
    expect(previews).toEqual([]);
    expect(setup.captureCharFrame()).toContain("guide");
    await focusLive(setup, "installed-skill-choice-submit");
    await parsedEnter(setup);
    await setup.waitFor(() => previews.length === 1);
    expect(previews).toEqual([
      {
        level: "global",
        collection: "engineering",
        additions: [{ name: "guide", address }],
        removals: [],
        expectedOwner: globalOwner,
      },
    ]);
    await setup.waitFor(() => changes.length === 1);
    expect(changes).toEqual([
      {
        method: "editMembers",
        request: {
          level: "global",
          collection: "engineering",
          additions: [{ name: "guide", address }],
          removals: [],
          expectedOwner: globalOwner,
          reviewedAffected: [],
        },
      },
    ]);
    expect(changes).toHaveLength(1);
    writing.resolve(result({ level: "global", file: "skctl.jsonc", changed: true }));
  } finally {
    setup.renderer.destroy();
  }
});
test("Details Add to collection previews and commits the second same-ID direct owner", async () => {
  const changes: unknown[] = [];
  const previews: Parameters<TuiCore["previewMembershipBatch"]>[0][] = [];
  const writing = deferred<
    OperationResult<{
      readonly level: "project";
      readonly file: string;
      readonly changed: true;
    }>
  >();
  const base = directSourceCore(projection());
  const core = {
    ...base,
    getWorkspace: () => Effect.succeed(result(projection())),
    ...membershipConfiguration(base, projectOwner, changes, previews, writing),
  };
  const setup = await testRender(() => <App {...testCoreRuntime()} core={core} exit={() => {}} />, {
    width: 120,
    height: 40,
  });
  try {
    await openDetailsActions(setup, false);
    await focusLive(setup, "reader-details-action-skill-add-to-collection");
    expect(setup.renderer.currentFocusedRenderable?.id).toBe(
      "reader-details-action-skill-add-to-collection",
    );
    await parsedEnter(setup);
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "collection-handoff-choice",
    );
    await chooseCollection(setup, 1);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("installed-skill-name-0"));
    expect(setup.renderer.root.findDescendantById("installed-skill-choice-submit")).toBeDefined();
    expect(previews).toEqual([]);
    expect(setup.captureCharFrame()).toContain("guide");
    await focusLive(setup, "installed-skill-choice-submit");
    await parsedEnter(setup);
    await setup.waitFor(() => previews.length === 1);
    expect(previews).toEqual([
      {
        level: "project",
        collection: "engineering",
        additions: [{ name: "guide", address }],
        removals: [],
        expectedOwner: projectOwner,
      },
    ]);
    await setup.waitFor(() => changes.length === 1);
    expect(changes).toEqual([
      {
        method: "editMembers",
        request: {
          level: "project",
          collection: "engineering",
          additions: [{ name: "guide", address }],
          removals: [],
          expectedOwner: projectOwner,
          reviewedAffected: [],
        },
      },
    ]);
    writing.resolve(result({ level: "project", file: "skctl.jsonc", changed: true }));
  } finally {
    setup.renderer.destroy();
  }
});
test("Details Add to collection owner cancellation leaves membership unchanged and restores its originating action focus", async () => {
  const changes: unknown[] = [];
  const previews: Parameters<TuiCore["previewMembershipBatch"]>[0][] = [];
  const writing = deferred<
    OperationResult<{
      readonly level: "global";
      readonly file: string;
      readonly changed: true;
    }>
  >();
  const base = directSourceCore(projection());
  const core = {
    ...base,
    collections: membershipConfiguration(base, globalOwner, changes, previews, writing),
  };
  const setup = await testRender(() => <App {...testCoreRuntime()} core={core} exit={() => {}} />, {
    width: 120,
    height: 40,
  });
  try {
    await openDetailsActions(setup);
    await parsedEnter(setup);
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "collection-handoff-choice",
    );
    await chooseCollection(setup, 0);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("installed-skill-name-0"));
    await parsedEscape(setup);
    await setup.waitFor(
      () =>
        setup.renderer.currentFocusedRenderable?.id ===
        "reader-details-action-skill-add-to-collection",
    );
    expect(changes).toEqual([]);
    await parsedEnter(setup);
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "collection-handoff-choice",
    );
    await parsedEscape(setup);
    await setup.waitFor(
      () =>
        setup.renderer.currentFocusedRenderable?.id ===
        "reader-details-action-skill-add-to-collection",
    );
    expect(changes).toEqual([]);
  } finally {
    setup.renderer.destroy();
  }
});
test("Details offers creation when the installed Skill has no Collection destination", async () => {
  const noChoices = projection();
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore({
          ...noChoices,
          configs: noChoices.configs.map((config) => ({
            ...config,
            direct: { ...config.direct, collections: [] },
          })),
          effective: {
            status: "complete",
            sources: noChoices.effective.sources,
            collections: [],
            use: [],
            useEntries: { collections: [], skills: [] },
            managed: false,
            agent: noChoices.effective.agent,
            collectionsView: [],
          },
        })}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openDetailsActions(setup, false);
    const action = live(setup, "reader-details-action-skill-add-to-collection");
    expect(action.focusable).toBe(true);
    await focusLive(setup, action.id);
    await parsedEnter(setup);
    await focusLive(setup, "collection-handoff-create");
    await parsedEnter(setup);
    expect(setup.renderer.root.findDescendantById("collection-create-id")).toBeDefined();
  } finally {
    setup.renderer.destroy();
  }
});
test("Details direct Config relationship mounts its exact declaration owner", async () => {
  const setup = await testRender(
    () => <App {...testCoreRuntime()} core={directSourceCore(projection())} exit={() => {}} />,
    { width: 120, height: 40 },
  );
  try {
    await openRelationships(setup, "source");
    await enterLive(setup, "source-view-tab-settings");
    await enterLive(setup, "source-command-config");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "config-source-browser",
    );
    await setup.waitForFrame((frame) => frame.includes("/workspace/skctl/skctl.jsonc"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("team-main");
    expect(frame).toContain("/workspace/skctl/skctl.jsonc");
    expect(frame).toContain("https://github.com/acme/main");
    await parsedEscape(setup);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("source-details-pane"));
    await returnToReaderDetails(setup);
  } finally {
    setup.renderer.destroy();
  }
});
test.each([
  [120, 40],
  [80, 24],
  [43, 30],
] as const)(
  "Details direct Source keeps its exact selection and Reader/browser return at %ix%i",
  async (width, height) => {
    const setup = await testRender(
      () => <App {...testCoreRuntime()} core={directSourceCore(projection())} exit={() => {}} />,
      { width, height },
    );
    try {
      await openRelationships(setup, "source");
      await setup.waitFor(
        () => setup.renderer.currentFocusedRenderable?.id === "source-view-tab-installed",
      );
      expect(live(setup, "source-details-pane").height).toBeGreaterThan(0);
      expect(live(setup, "source-view-tab-installed").focused).toBe(true);
      if (width >= 100)
        expect((live(setup, "source-browser") as SelectRenderable).getSelectedOption()?.value).toBe(
          "team-main",
        );
      expect(setup.captureCharFrame()).toContain("team-main");
      expect(setup.renderer.root.findDescendantById("source-command-config")).toBeUndefined();
      await returnToReaderDetails(setup);
      expect(renderableText(live(setup, "reader-details-summary"))).toContain("Path: guide");
      await parsedEscape(setup);
      await parsedEscape(setup);
      await setup.waitFor(
        () => setup.renderer.currentFocusedRenderable?.id === "installed-skill-browser",
      );
      expect(setup.renderer.root.findDescendantById("reader-views")).toBeDefined();
      expect(selectedReaderTab(setup)).toBe(0);
    } finally {
      setup.renderer.destroy();
    }
  },
);
test("Details contributed Config Source relationship mounts exact provenance", async () => {
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(contributedProjection())}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openRelationships(setup, "source", { source: "team-config/lark", path: "guide" });
    await enterLive(setup, "source-view-tab-settings");
    await enterLive(setup, "source-command-config-source");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "config-config-source-browser",
    );
    const browser = setup.renderer.root.findDescendantById("config-config-source-browser");
    if (!browser) throw new Error("Config Source browser was not mounted");
    expect(setup.renderer.currentFocusedRenderable === browser).toBe(true);
    await parsedEnter(setup);
    await setup.waitFor(
      () => !!setup.renderer.root.findDescendantById("config-command-config-remove"),
    );
    setup.renderer.root.findDescendantById("config-command-config-remove")!.focus();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Config Source  team-config");
    const metadata = live(setup, "config-declaration-body");
    expect(renderableText(metadata)).toContain("/home/user/.config/skctl.jsonc");
    expect(frame).toContain("configSources/team-config");
    expect(renderableText(metadata)).toContain("https://github.com/acme/config");
    expect(renderableText(metadata)).toContain("abc123");
    expect(frame).not.toContain("Snapshot");
    expect(frame).not.toContain("Registry");
  } finally {
    setup.renderer.destroy();
  }
});
test("Details discloses the Local Config Source contributed declaration file", async () => {
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(localContributedProjection())}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openDetailsActions(setup, true, { source: "local-team/lark", path: "guide" });
    await focusLive(setup, "reader-details-metadata");
    await parsedEnter(setup);
    const details = setup.renderer.root.findDescendantById("reader-details") as ScrollBoxRenderable;
    const labels = (
      node: import("@opentui/core").BaseRenderable,
    ): import("@opentui/core").BaseRenderable[] => [node, ...node.getChildren().flatMap(labels)];
    const declaration = labels(details).find(
      (node) => node instanceof TextRenderable && node.plainText === "Contributed declaration file",
    )!;
    details.scrollChildIntoView(declaration.id);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(renderableText(details)).toContain("Config Source ID\nlocal-team");
    expect(renderableText(details)).toContain("Host level\nproject");
    expect(frame).toContain("Contributed");
    expect(frame).toContain("/workspace/shared-skills/skctl.jsonc");
    expect(renderableText(details)).toContain("Contributed declaration\n/sources/lark");
    expect(renderableText(details)).toContain("Namespace\nlocal-team");
    expect(renderableText(details)).toContain("Host file\n/workspace/skctl/skctl.jsonc");
    expect(renderableText(details)).toContain("Host pointer\n/configSources/local-team");
    expect(renderableText(details)).toContain(
      "Contributed declaration file\n/workspace/shared-skills/skctl.jsonc",
    );
  } finally {
    setup.renderer.destroy();
  }
});
test("Details only offers direct Collection owners and restores Details focus after a direct Config handoff", async () => {
  const contributed = contributedProjection();
  const setup = await testRender(
    () => <App {...testCoreRuntime()} core={directSourceCore(contributed)} exit={() => {}} />,
    { width: 120, height: 40 },
  );
  try {
    await openDetailsActions(setup, true, { source: "team-config/lark", path: "guide" });
    await parsedEnter(setup);
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "collection-handoff-choice",
    );
    expect(setup.captureCharFrame()).not.toContain("contributed (global)");
    await parsedEscape(setup);
    await setup.waitFor(
      () =>
        setup.renderer.currentFocusedRenderable?.id ===
        "reader-details-action-skill-add-to-collection",
    );
    await openRelationships(setup, "source", { source: "team-config/lark", path: "guide" });
    await enterLive(setup, "source-view-tab-settings");
    await enterLive(setup, "source-command-config-source");
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "config-config-source-browser",
    );
    await parsedEscape(setup);
    await returnToReaderDetails(setup, {
      source: "team-config/lark",
      path: "guide",
    });
  } finally {
    setup.renderer.destroy();
  }
});
test("Details Collection relation routes to its owning contributed Config Source and returns", async () => {
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(contributedAgentProjection())}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openRelationships(setup, "collection:contributed", {
      source: "team-config/lark",
      path: "guide",
    });
    await enterLive(setup, "collection-browser");
    await enterLive(setup, "collection-tabs-tab-settings");
    await enterLive(setup, "collection-configuration-details");
    expect(renderableText(live(setup, "collection-detail-pane"))).toContain(
      "/collections/contributed",
    );
    await enterLive(setup, "collection-location-open-global");
    const browser = setup.renderer.root.findDescendantById("config-config-source-browser");
    if (!browser) throw new Error("Config Source browser was not mounted");
    expect(setup.renderer.currentFocusedRenderable === browser).toBe(true);
    expect((browser as SelectRenderable).getSelectedOption()?.value).toBe(
      "/configSources/team-config",
    );
    await parsedEnter(setup);
    await setup.renderOnce();
    if (!setup.renderer.root.findDescendantById("config-source-inspector"))
      throw new Error(`Config Source inspector did not mount\n${setup.captureCharFrame()}`);
    await setup.waitFor(
      () => !!setup.renderer.root.findDescendantById("config-command-config-remove"),
    );
    const metadata = renderableText(live(setup, "config-declaration-body"));
    expect(metadata).toContain("/home/user/.config/skctl.jsonc");
    expect(metadata).toContain("/configSources/team-config");
    const contributions = live(setup, "config-source-contributions") as SelectRenderable;
    const collectionIndex = contributions.options.findIndex(
      (option) => option.name.trimEnd() === "Collection  contributed",
    );
    expect(collectionIndex).toBeGreaterThanOrEqual(0);
    await focusLive(setup, "config-source-contributions");
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable === contributions);
    setup.mockInput.pressArrow("down");
    await setup.waitFor(() => contributions.getSelectedIndex() === collectionIndex);
    await setup.flush();
    const frame = setup.captureCharFrame();
    expect(renderableText(live(setup, "config-declaration-body"))).toContain(
      "/configSources/team-config",
    );
    expect(frame).toContain("Collection  contributed");
    await parsedEscape(setup);
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("collection-detail-pane"));
    expect(
      setup.renderer.root.findDescendantById("reader-details-relationship-source"),
    ).toBeUndefined();
    await returnToReaderDetails(setup, {
      source: "team-config/lark",
      path: "guide",
    });
  } finally {
    setup.renderer.destroy();
  }
});
test("Details contributed Source relationship focuses the mounted Source surface with the exact Source ID", async () => {
  const setup = await testRender(
    () => (
      <App
        {...testCoreRuntime()}
        core={directSourceCore(contributedProjection())}
        exit={() => {}}
      />
    ),
    { width: 120, height: 40 },
  );
  try {
    await openRelationships(setup, "source", { source: "team-config/lark", path: "guide" });
    await setup.waitFor(
      () => setup.renderer.currentFocusedRenderable?.id === "source-view-tab-installed",
    );
    expect(
      (
        setup.renderer.root.findDescendantById("source-browser") as SelectRenderable
      ).getSelectedOption()?.value,
    ).toBe("team-config/lark");
    expect(setup.captureCharFrame()).toContain("team-config/lark");
    expect(live(setup, "source-details-pane").height).toBeGreaterThan(0);
    expect(live(setup, "source-view-tab-installed").focused).toBe(true);
    expect(setup.renderer.root.findDescendantById("source-command-config-source")).toBeUndefined();
  } finally {
    setup.renderer.destroy();
  }
});

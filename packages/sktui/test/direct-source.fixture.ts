import { onTestFinished } from "bun:test";
import { Effect } from "effect";
import type {
  ConfigSourceImpact,
  CoreEnvironment,
  OperationResult,
  UpdateObservation,
  WorkspaceView,
} from "@skctl/core";
import type { TuiCore } from "../src/session";
import type { testRender } from "@opentui/solid";
import { CodeRenderable, SelectRenderable, type BaseRenderable } from "@opentui/core";
import { createTuiSession } from "../src/session";
import { createOperationState } from "../src/operation-state";
import { createProjection } from "../src/projection";
import { createWorkspaceState } from "../src/workspace/state";
import { createCollectionsState } from "../src/collections/state";
import { createConfigState } from "../src/config/state";
import { focusLive, parsedEnter } from "./reader-test-controls";
import { testCoreRuntime } from "./test-core-runtime";
export function testProjection() {
  const operation = createOperationState();
  const projection = createProjection(operation, {
    workspace: createWorkspaceState(),
    collections: createCollectionsState(),
    config: createConfigState(),
  });
  return { projection, operation };
}
export function testEffects(core: TuiCore, environment?: CoreEnvironment) {
  const { projection, operation } = testProjection();
  const host = testCoreRuntime(environment);
  const session = createTuiSession(
    core,
    operation,
    projection.outcomes,
    host.boundary,
    host.environment,
  );
  onTestFinished(() => host.onSessionTeardown(Promise.try(session.teardown)));
  return { ...session, operation };
}
export const directOwner = {
  level: "project" as const,
  file: "/workspace/skctl/skctl.jsonc",
  pointer: "/sources/team-main",
};
export const configSourceOwner = {
  level: "global" as const,
  file: "/home/user/.config/skctl.jsonc",
  pointer: "/configSources/team-config",
};
export function workspaceProjection(
  options: {
    readonly includeDirect?: boolean;
    readonly includeContribution?: boolean;
  } = {},
): WorkspaceView {
  const includeDirect = options.includeDirect ?? true;
  const includeContribution = options.includeContribution ?? true;
  const sources = [
    ...(includeDirect
      ? [
          {
            id: "team-main",
            kind: "github" as const,
            origin: "https://github.com/acme/main",
            root: "skills",
            ref: "main",
            provenance: { level: "global" as const },
            selectors: [],
          },
        ]
      : []),
    ...(includeContribution
      ? [
          {
            id: "team-config/lark",
            kind: "github" as const,
            origin: "https://github.com/acme/config",
            root: "skills",
            ref: "main",
            provenance: { level: "global" as const },
            contribution: {
              configSource: configSourceOwner,
              declaration: {
                level: "global" as const,
                pointer: "/sources/lark",
              },
            },
            selectors: [],
          },
        ]
      : []),
  ];
  return {
    project: { root: "/workspace/skctl", resolution: "explicit" },
    configs: [
      {
        level: "global",
        file: { status: "valid", file: configSourceOwner.file },
        direct: {
          sources: [],
          configSources: [
            {
              id: "team-config",
              owner: configSourceOwner,
              binding: { kind: "local", path: "/shared/config", root: "." },
              adoption: { status: "live" },
              contributed: { sources: [], collections: [] },
            },
          ],
          collections: [],
          collectionUse: [],
          integrations: [],
        },
        contributed: { sources: [], collections: [] },
      },
      {
        level: "project",
        file: { status: "valid", file: directOwner.file },
        direct: {
          sources: includeDirect
            ? [
                {
                  ...sources[0]!,
                  trackedRef: sources[0]!.ref,
                  ref: { id: "team-main", owner: directOwner },
                },
              ]
            : [],
          configSources: [],
          collections: [],
          collectionUse: [],
          integrations: [],
        },
        contributed: {
          sources: includeContribution ? [sources.at(-1)!] : [],
          collections: [],
        },
      },
    ],
    effective: {
      status: "complete",
      sources,
      collections: [],
      use: [],
      useEntries: { collections: [], skills: [] },
      managed: false,
      collectionsView: [],
      agent: {
        status: "unavailable",
        integration: [],
        use: [],
        reasons: [],
        catalog: [],
      },
    },
    installedSkills: [],
    diagnostics: [],
  };
}
const result = <T>(value: T): Effect.Effect<OperationResult<T>> =>
  Effect.succeed({ value, diagnostics: [] });
const applied = () => result(undefined);
const changed = () => result({ level: directOwner.level, file: directOwner.file, changed: true });
const useChanged = () =>
  result({
    level: directOwner.level,
    file: directOwner.file,
    changed: true,
    use: { before: [], after: [] },
  });

function configImpact(kind: ConfigSourceImpact["kind"], id: string, exactRevision?: string) {
  return result<ConfigSourceImpact>({
    kind,
    id,
    owner: configSourceOwner,
    binding: { kind: "github", origin: "https://github.com/team/config", root: "", ref: "main" },
    ...(exactRevision === undefined ? {} : { exactRevision }),
    declarationRetained: kind !== "config-source-removal",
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
  });
}

export function directSourceCore(projection: WorkspaceView, hooks: Partial<TuiCore> = {}): TuiCore {
  return {
    setCollectionContent: changed,
    inspectCollection: () => Effect.die(new Error("Unexpected inspection")),
    getWorkspace: () => result(projection),
    registerSource: changed,
    discoverSkills: ({ source }) => result({ source, kind: "github", candidates: [] }),
    previewSourceRemoval: ({ source }) =>
      result({
        kind: "source-removal",
        source,
        owner: directOwner,
        installed: [],
        repairs: [],
        blockers: [],
        allowed: true,
      }),
    removeSource: applied,
    loadInstalledSkill: ({ address }) =>
      Effect.succeed({
        address,
        name: address.path,
        description: "",
        rawText: `# ${address.path}`,
        markdownText: `# ${address.path}`,
      }),
    listInstalledResources: () => Effect.succeed([]),
    readInstalledResource: ({ path }) =>
      Effect.succeed({
        kind: "not-text",
        path,
        reason: "unsupported",
        metadata: { path, kind: "file" },
      }),
    installSkills: () => result([]),
    previewUninstall: ({ source, paths }) =>
      result({
        kind: "uninstall",
        installed: paths.map((path) => ({ source, path })),
        directMemberships: [],
        disappearingSelectors: [],
        retainedSelectors: [],
        blockers: [],
        allowed: true,
      }),
    uninstallSkills: applied,
    previewRebind: ({ source, path, owner, ownerPath }) =>
      result({
        kind: "rebind",
        address: { source, path },
        owner,
        ownerPath: ownerPath ?? path,
        proof: "proven",
        scope: "captured-workspace",
        limitation: "External projects are not inspected",
        baseline: "rebind-baseline",
        directMemberships: [],
        blockers: [],
        allowed: true,
      }),
    rebindSkill: applied,
    checkUpdate: ({ source }) =>
      result<UpdateObservation>({
        source,
        kind: "github",
        baseline: `baseline:${source}`,
        changed: [],
        added: [],
        removed: [],
        unchanged: [],
      }),
    getUpdateBaseline: ({ source }) => result(`baseline:${source}`),
    previewUpdate: () => Effect.die(new Error("Unexpected update preview")),
    updateSkills: applied,
    registerConfigSource: () =>
      result({ level: "global", file: configSourceOwner.file, changed: true }),
    observeConfigSource: ({ id }) =>
      result({
        id,
        kind: "github",
        exactRevision: "a".repeat(40),
        contributions: { sources: [], collections: [] },
      }),
    previewConfigAdoption: ({ id, exactRevision }) =>
      configImpact("config-source-adopt", id, exactRevision),
    adoptConfigSource: applied,
    previewConfigForget: ({ id }) => configImpact("config-source-forget", id),
    forgetConfig: applied,
    previewConfigRemoval: ({ id }) => configImpact("config-source-removal", id),
    removeConfig: applied,
    createCollection: changed,
    previewCollectionRename: (request) =>
      result({
        kind: "collection-rename",
        ...request,
        scope: "captured-workspace",
        limitation: "External projects are not inspected",
        baseline: "rename-baseline",
        declarations: [],
        references: [],
        addresses: [],
        blockers: [],
        allowed: true,
      }),
    renameCollection: (request) => result(request.reviewedImpact),
    removeCollection: changed,
    addMember: changed,
    removeMember: changed,
    editMembers: changed,
    importMembers: changed,
    addReference: changed,
    removeReference: changed,
    setLink: changed,
    previewAddToCollection: (request) =>
      result({
        kind: "add-to-collection",
        collection: request.collection,
        address: request.address,
        decision: { kind: "direct", owner: directOwner },
        intent: { owner: directOwner, stableEntryName: request.name, address: request.address },
        existing: [],
        blockers: [],
        allowed: true,
      }),
    previewMembershipRemoval: (request) =>
      result({
        kind: "membership-removal",
        collection: request.collection,
        name: request.name,
        decision: { kind: "direct", owner: directOwner },
        affected: request.expectedAddress
          ? [
              {
                selector: `${request.collection}:${request.name}`,
                address: request.expectedAddress,
                paths: [],
              },
            ]
          : [],
        retained: [],
        disappearing: [],
        linkActions: [],
        allowed: true,
      }),
    previewMembershipBatch: (request) =>
      result({
        kind: "membership-batch",
        collection: request.collection,
        decision: { kind: "direct", owner: directOwner },
        additions: request.additions,
        removals: request.removals,
        affected: [],
        blockers: [],
        effectful: true,
        allowed: true,
      }),
    previewImport: (request) =>
      result({
        kind: "collection-import",
        source: request.from,
        destination: request.into,
        owner: directOwner,
        additions: [],
        skipped: [],
        conflicts: [],
        allowed: true,
      }),
    previewAddReference: (request) =>
      result({
        kind: "reference",
        collection: request.collection,
        name: request.name,
        referencedCollection: request.target,
        description: request.description,
        owner: directOwner,
        decision: { kind: "direct", owner: directOwner },
        allowed: true,
      }),
    previewRemoveReference: (request) =>
      result({
        kind: "reference",
        collection: request.collection,
        name: request.name,
        referencedCollection: request.expected?.collection ?? "target",
        description: request.expected?.description ?? "",
        owner: directOwner,
        decision: { kind: "direct", owner: directOwner },
        allowed: true,
      }),
    previewLinkChange: (request) =>
      result({
        kind: "link-change",
        collection: request.collection,
        target: request.target,
        owner: directOwner,
        linked: request.linked,
        members: [],
        disappearingSelectors: [],
        retainedSelectors: [],
        blockers: [],
        allowed: true,
      }),
    previewCollectionRemoval: ({ collection, level }) => {
      const owner = { level, file: directOwner.file, pointer: `/collections/${collection}` };
      return result({
        kind: "collection-removal",
        owner,
        decision: { kind: "direct", owner },
        repository: { derived: false, producers: [] },
        disappearingSelectors: [],
        retainedSelectors: [],
        blockers: [],
        allowed: true,
      });
    },
    setUse: useChanged,
    addUse: useChanged,
    removeUse: useChanged,
    previewCollectionUse: (request) =>
      result({
        kind: "collection-use",
        scope: "captured-workspace",
        limitation:
          "Only the captured workspace is inspected; other projects and external consumers are not rewritten.",
        baseline: "fixture-baseline",
        owner: directOwner,
        oldCollections: [],
        newCollections: request.collections,
        affectedSelectors: [],
        newlyExposed: [],
        removedAtOwner: [],
        retained: [],
        alternateOwners: [],
        currentComplete: true,
        proposedComplete: true,
        blockers: [],
        allowed: true,
      }),
    ...hooks,
  };
}
async function settleReaderHighlighting(node: BaseRenderable): Promise<void> {
  if (node instanceof CodeRenderable) await node.highlightingDone;
  for (const child of node.getChildren()) await settleReaderHighlighting(child);
}
/** Focuses the directly mounted Reader, entering it from the browser when visible. */
export async function openReaderFromInspector(setup: Awaited<ReturnType<typeof testRender>>) {
  const browserNode = setup.renderer.root.findDescendantById("installed-skill-browser");
  if (browserNode instanceof SelectRenderable && browserNode.options.length > 0) {
    const browser = await focusLive(setup, "installed-skill-browser");
    await parsedEnter(setup);
    await setup.waitFor(
      () =>
        setup.renderer.currentFocusedRenderable !== browser &&
        !!setup.renderer.root.findDescendantById("reader-views"),
    );
  } else {
    await setup.waitFor(() => !!setup.renderer.root.findDescendantById("reader-views"));
    const current = setup.renderer.root.findDescendantById("reader-scrollbox");
    if (current) await focusLive(setup, "reader-scrollbox");
    else await focusLive(setup, "reader-tabs-tab-resources");
  }
  await setup.waitFor(() => {
    const readerTargets = [
      "reader-scrollbox",
      "resource-browser",
      "reader-details",
      "reader-resources-status",
      "reader-tabs-tab-skill",
      "reader-tabs-tab-resources",
    ];
    return readerTargets.some((id) => !!setup.renderer.root.findDescendantById(id));
  });
  const target = [
    "reader-scrollbox",
    "resource-browser",
    "reader-details",
    "reader-resources-status",
    "reader-tabs-tab-skill",
    "reader-tabs-tab-resources",
  ].find((id) => !!setup.renderer.root.findDescendantById(id));
  if (target) await focusLive(setup, target);
  await settleReaderHighlighting(setup.renderer.root);
  await setup.renderOnce();
  await setup.waitFor(() => {
    const views = setup.renderer.root.findDescendantById("reader-views");
    const skillTab = setup.renderer.root.findDescendantById("reader-tabs-tab-skill");
    const resourcesTab = setup.renderer.root.findDescendantById("reader-tabs-tab-resources");
    const more = setup.renderer.root.findDescendantById("reader-more");
    return !!views && !!skillTab && !!resourcesTab && !!more;
  });
}

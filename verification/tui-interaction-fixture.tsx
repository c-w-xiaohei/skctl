/** @jsxImportSource @opentui/solid */
// Native production App, isolated API functions. No real files or transports.
import { createCliRenderer } from "@opentui/core";
import { Cause, Effect, Exit } from "effect";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runTui } from "../packages/sktui/src/app";
import {
  InvalidArgument,
  ProviderUnavailable,
  type CollectionView,
  type ConfigSourceImpact,
  type LinkChangeImpact,
  type MembershipBatchImpact,
  type ReferenceImpact,
  type WorkspaceView,
  type OperationResult,
  type SourceBindingView,
} from "@skctl/core";
import type { TuiCore } from "../packages/sktui/src/session";
const output = "tmp/tui-interaction-audit/fixture-calls.ndjson";
const result = <T,>(value: T): OperationResult<T> => ({ value, diagnostics: [] });
const owner = (pointer: string, level: "project" | "global" | "local" = "project") => ({
  level,
  file: `/virtual/${level}/skctl.jsonc`,
  pointer,
});
const configOwner = owner("/configSources/team-config", "global");
const contribution = {
  configSource: configOwner,
  declaration: { level: "global" as const, pointer: "/collections/shared" },
};
const guide = { source: "team-main", path: "guide" };
const second = { source: "other", path: "guide" };
const sources: SourceBindingView[] = [
  {
    id: "team-main",
    kind: "github",
    origin: "https://github.com/fixture/main",
    root: "skills",
    ref: "main",
    provenance: { level: "project" },
    selectors: [],
  },
  {
    id: "other",
    kind: "local",
    origin: "/virtual/other",
    root: ".",
    provenance: { level: "local" },
    selectors: [],
  },
  {
    id: "team-config/shared",
    kind: "git",
    origin: "https://fixture.invalid/shared.git",
    root: "skills",
    ref: "main",
    provenance: { level: "global" },
    contribution,
    selectors: [],
  },
];
const collections: CollectionView[] = [
  {
    id: "team",
    declared: [owner("/collections/team")],
    repository: { derived: false, producers: [] },
    members: [
      {
        name: "guide",
        address: guide,
        paths: [
          {
            kind: "direct",
            collection: "team",
            entryName: "guide",
            owner: owner("/collections/team/members/guide"),
          },
        ],
      },
    ],
    references: [
      {
        name: "docs",
        collection: "documentation",
        description: "Nested reading",
        owner: owner("/collections/team/references/docs"),
      },
    ],
    links: [],
  },
  {
    id: "documentation",
    declared: [owner("/collections/documentation")],
    repository: { derived: false, producers: [] },
    members: [
      {
        name: "other-guide",
        address: second,
        paths: [
          {
            kind: "direct",
            collection: "documentation",
            entryName: "other-guide",
            owner: owner("/collections/documentation/members/other-guide"),
          },
        ],
      },
    ],
    references: [],
    links: [],
  },
  {
    id: "shared",
    declared: [{ ...owner("/collections/shared", "global"), contribution }],
    repository: { derived: false, producers: [] },
    members: [],
    references: [],
    links: [],
  },
  {
    id: "repository",
    declared: [],
    repository: { derived: true, producers: [guide] },
    members: [
      {
        name: "guide",
        address: guide,
        paths: [
          {
            kind: "repository-derived",
            repository: "repository",
            source: guide.source,
            path: guide.path,
          },
        ],
      },
    ],
    references: [],
    links: [],
  },
];
const useOwner = owner("/use/0");
let projection: WorkspaceView = {
  project: { root: "/virtual/project", resolution: "explicit" },
  configs: (["global", "project", "local"] as const).map(
    (level): WorkspaceView["configs"][number] => ({
      level,
      file: { status: "valid", file: owner("", level).file },
      direct: {
        sources: sources
          .filter((source) => !source.contribution && source.provenance.level === level)
          .map((source) => ({
            ...source,
            trackedRef: source.ref,
            ref: { id: source.id, owner: owner(`/sources/${source.id}`, level) },
          })),
        configSources:
          level === "global"
            ? [
                {
                  id: "team-config",
                  owner: configOwner,
                  binding: { kind: "local", path: "/virtual/config", root: "." },
                  adoption: { status: "live" },
                  contributed: {
                    sources: [sources[2]!],
                    collections: [
                      {
                        id: "shared",
                        owner: { ...owner("/collections/shared", "global"), contribution },
                      },
                    ],
                  },
                },
                {
                  id: "remote-git",
                  owner: owner("/configSources/remote-git", level),
                  binding: {
                    kind: "git",
                    origin: "https://fixture.invalid/config.git",
                    root: ".",
                    ref: "main",
                  },
                  adoption: { status: "not-adopted" },
                  contributed: { sources: [], collections: [] },
                },
                {
                  id: "remote-github",
                  owner: owner("/configSources/remote-github", level),
                  binding: {
                    kind: "github",
                    origin: "https://github.com/fixture/config",
                    root: ".",
                    ref: "main",
                  },
                  adoption: { status: "adopted", commit: "a".repeat(40) },
                  contributed: { sources: [], collections: [] },
                },
              ]
            : [],
        collections: collections.flatMap((collection) =>
          collection.declared
            .filter((item) => item.level === level && !item.contribution)
            .map((item) => ({ id: collection.id, owner: item })),
        ),
        collectionUse: level === "project" ? [{ collection: "team", owner: useOwner }] : [],
        integrations:
          level === "project" ? [{ kind: "opencode", owner: owner("/agent/integration/0") }] : [],
      },
      contributed: {
        sources: level === "global" ? [sources[2]!] : [],
        collections: level === "global" ? ["shared"] : [],
      },
    }),
  ),
  effective: {
    status: "complete",
    sources,
    collections: collections.map((item) => item.id),
    use: ["team"],
    managed: true,
    collectionsView: collections,
    agent: {
      status: "available",
      integration: [owner("/agent/integration/0")],
      use: [useOwner],
      reasons: [],
      catalog: [
        { selector: "team:guide", name: "guide", description: "Primary guide", aliases: [] },
        {
          selector: "team/docs:other-guide",
          name: "guide",
          description: "Reference guide",
          aliases: [],
        },
      ],
    },
  },
  installedSkills: [
    guide,
    second,
    { source: "team-config/shared", path: "shared-guide" },
    ...Array.from({ length: 28 }, (_, index) => ({
      source: "team-main",
      path: `sample-${String(index).padStart(2, "0")}`,
    })),
  ].map((address, index): WorkspaceView["installedSkills"][number] => ({
    address,
    name: index < 2 ? "guide" : address.path,
    description: index === 1 ? "Same name, different source" : `Fixture Skill ${index}`,
    owner: { source: address.source, health: "healthy", relevantRemoteRevision: "a".repeat(40) },
    source: sources.find((source) => source.id === address.source),
    collections:
      index === 0
        ? [{ id: "team", entry: "guide", paths: collections[0]!.members[0]!.paths }]
        : index === 1
          ? [
              {
                id: "documentation",
                entry: "other-guide",
                paths: collections[1]!.members[0]!.paths,
              },
            ]
          : [],
    selectors: index === 0 ? ["team:guide"] : [],
    selectorViews:
      index === 0
        ? {
            status: "complete",
            values: [
              {
                selector: "team:guide",
                collection: "team",
                entry: "guide",
                paths: collections[0]!.members[0]!.paths,
                useOwners: [useOwner],
                exposurePaths: [{ owner: useOwner, segments: [{ collection: "team" }] }],
              },
            ],
          }
        : { status: "unavailable" },
    aliases: [],
    problems: [],
  })),
  diagnostics: [],
};
// Unsupported operations fail visibly rather than silently simulate completed domain changes.
const unsupportedMessage =
  "Fixture does not implement this operation; use a focused isolated App test";
const unsupported = () => Effect.fail(new InvalidArgument({ message: unsupportedMessage }));
const decision = (collection: string) => ({
  kind: "direct" as const,
  owner: owner(`/collections/${collection}`),
});
const emptyDelta: ConfigSourceImpact["delta"] = {
  addedSources: [],
  changedSources: [],
  removedSources: [],
  addedCollections: [],
  changedCollections: [],
  removedCollections: [],
};
const core: TuiCore = {
  inspectCollection: () => Effect.die(new Error("Unexpected fixture inspection")),
  getWorkspace: () => Effect.sync(() => result(structuredClone(projection))),
  loadInstalledSkill: ({ address }) => {
    const markdownText =
      `# ${address.source} / ${address.path}\n\nneedle first\n\n` +
      Array.from(
        { length: 65 },
        (_, index) => `Line ${index}: ${index % 8 === 0 ? "needle" : "content"}\n`,
      ).join("\n") +
      "\n```ts\nconst needle = true;\n```\n";
    return Effect.succeed({
      address,
      name: address.path,
      description: "Fixture content",
      rawText: `---\ntitle: ${address.path}\n---\n${markdownText}`,
      markdownText,
    });
  },
  listInstalledResources: () =>
    Effect.succeed([
      { path: "docs", kind: "directory" as const },
      { path: "docs/guide.md", kind: "file" as const, size: 100 },
      { path: "notes.txt", kind: "file" as const, size: 50 },
      { path: "blob.bin", kind: "file" as const, size: 8 },
      { path: "image.png", kind: "file" as const, size: 64 },
      { path: "large.txt", kind: "file" as const, size: 30000000 },
      { path: "link", kind: "symlink" as const },
      { path: "submodule", kind: "gitlink" as const, gitlinkCommit: "a".repeat(40) },
    ]),
  readInstalledResource: ({ path }) =>
    Effect.succeed(
      path.endsWith(".md") || path === "notes.txt"
        ? {
            kind: "text" as const,
            path,
            format: path.endsWith(".md") ? ("markdown" as const) : ("text" as const),
            text: `# ${path}\n\nresource needle\n\n${"Long content\n".repeat(60)}`,
          }
        : {
            kind: "not-text" as const,
            path,
            reason:
              path === "blob.bin"
                ? ("binary" as const)
                : path === "large.txt"
                  ? ("too-large" as const)
                  : ("unsupported" as const),
            metadata: {
              path,
              kind:
                path === "link"
                  ? ("symlink" as const)
                  : path === "submodule"
                    ? ("gitlink" as const)
                    : ("file" as const),
            },
          },
    ),
  previewUninstall: ({ source, paths }) =>
    Effect.succeed(
      result({
        kind: "uninstall",
        installed: paths.map((path) => ({ source, path })),
        directMemberships: [],
        disappearingSelectors: [],
        retainedSelectors: [],
        blockers: [],
        allowed: true,
      }),
    ),
  uninstallSkills: ({ source, paths }) =>
    Effect.sync(() => {
      projection = {
        ...projection,
        installedSkills: projection.installedSkills.filter(
          (skill) => skill.address.source !== source || !paths.includes(skill.address.path),
        ),
      };
      return result(undefined);
    }),
  previewRebind: ({ source, path, owner: nextOwner, ownerPath }) =>
    Effect.succeed(
      result({
        kind: "rebind",
        address: { source, path },
        owner: nextOwner,
        ownerPath: ownerPath ?? path,
        proof: "proven",
        scope: "captured-workspace",
        limitation: "External projects are not inspected",
        baseline: "fixture-rebind-baseline",
        directMemberships: [],
        blockers: [],
        allowed: true,
      }),
    ),
  rebindSkill: unsupported,
  installSkills: unsupported,
  checkUpdate: ({ source }) =>
    Effect.succeed(
      result({
        source,
        kind: "github",
        baseline: "fixture-update-baseline",
        exactRevision: "b".repeat(40),
        changed: [{ path: "guide", name: "guide", description: "Fixture update available" }],
        added: [],
        removed: [],
        unchanged: [],
      }),
    ),
  previewUpdate: unsupported,
  getUpdateBaseline: () => Effect.succeed(result("fixture-update-baseline")),
  updateSkills: unsupported,
  registerSource: unsupported,
  previewSourceRemoval: ({ source }) =>
    Effect.succeed(
      result({
        kind: "source-removal",
        source,
        owner: owner(`/sources/${source}`),
        installed: [],
        repairs: [],
        blockers: [],
        allowed: true,
      }),
    ),
  removeSource: unsupported,
  discoverSkills: ({ source }) =>
    Effect.succeed(
      result({
        source,
        kind: "github",
        exactRevision: "a".repeat(40),
        candidates: [{ path: "new-guide", name: "new-guide", description: "Discoverable fixture" }],
      }),
    ),
  registerConfigSource: unsupported,
  observeConfigSource: ({ id }) =>
    Effect.succeed(
      result({
        id,
        kind: "github",
        exactRevision: "a".repeat(40),
        contributions: { sources: [], collections: [] },
      }),
    ),
  previewConfigAdoption: ({ id, exactRevision, observation }) => {
    const source = projection.configs
      .flatMap((config) => config.direct.configSources)
      .find((item) => item.id === id);
    if (!source || source.binding.kind === "local") return unsupported();
    return Effect.succeed(
      result({
        kind: "config-source-adopt",
        id,
        owner: source.owner,
        binding: source.binding,
        exactRevision,
        declarationRetained: true,
        contributions: observation?.contributions ?? { sources: [], collections: [] },
        delta: emptyDelta,
        affectedInstalled: [],
        disappearingSelectors: [],
        blockers: [],
        allowed: true,
      }),
    );
  },
  adoptConfigSource: unsupported,
  previewConfigForget: unsupported,
  forgetConfig: unsupported,
  previewConfigRemoval: unsupported,
  removeConfig: unsupported,
  createCollection: unsupported,
  setCollectionContent: unsupported,
  previewCollectionRename: unsupported,
  renameCollection: unsupported,
  removeCollection: unsupported,
  addMember: unsupported,
  removeMember: unsupported,
  editMembers: unsupported,
  importMembers: unsupported,
  addReference: unsupported,
  removeReference: unsupported,
  setLink: unsupported,
  previewAddToCollection: unsupported,
  previewMembershipRemoval: unsupported,
  previewMembershipBatch: (request) =>
    Effect.succeed(
      result<MembershipBatchImpact>({
        kind: "membership-batch",
        collection: request.collection,
        decision: decision(request.collection),
        additions: request.additions,
        removals: request.removals,
        affected: [],
        blockers: [],
        effectful: true,
        allowed: true,
      }),
    ),
  previewImport: unsupported,
  previewAddReference: (request) => {
    const declaration = decision(request.collection);
    return Effect.succeed(
      result<ReferenceImpact>({
        kind: "reference",
        collection: request.collection,
        name: request.name,
        referencedCollection: request.target,
        description: request.description,
        owner: declaration.owner,
        decision: declaration,
        allowed: true,
      }),
    );
  },
  previewRemoveReference: unsupported,
  previewLinkChange: (request) =>
    Effect.succeed(
      result<LinkChangeImpact>({
        kind: "link-change",
        collection: request.collection,
        target: request.target,
        owner: owner(`/collections/${request.collection}/links/0`, request.level),
        linked: request.linked,
        members: [],
        disappearingSelectors: [],
        retainedSelectors: [],
        blockers: [],
        allowed: true,
      }),
    ),
  previewCollectionRemoval: unsupported,
  setUse: unsupported,
  addUse: unsupported,
  removeUse: unsupported,
  previewCollectionUse: unsupported,
};
// Installed effects are intercepted before mounting. No pass-through to a real Core.
// Failure/delay is selected by exact `family.method`, so no fixture-only UI keys steal inputs.
const failOnce = new Set((process.env.TUI_FIXTURE_FAIL_ONCE ?? "").split(",").filter(Boolean));
const delay = Number(process.env.TUI_FIXTURE_DELAY_MS ?? 0);
if (!Number.isFinite(delay) || delay < 0 || delay > 10000) throw new Error("Invalid fixture delay");
// Keep the fixture-side completion visible even after the App cancels its request.
const ignoreAbort = process.env.TUI_FIXTURE_IGNORE_ABORT === "1";
const counts = new Map<string, number>();
let sequence = 0;
const errors: unknown[] = [];
let writes = Promise.resolve();
function record(event: object) {
  // Focus events cannot await I/O. Keep the queue usable through the final exit record.
  writes = writes
    .then(() => appendFile(output, JSON.stringify({ pid: process.pid, ...event }) + "\n"))
    .catch((error) => {
      if (!errors.length) errors.push(error);
    });
  return writes;
}
const describeFailure = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) return "Interrupted";
  const failure = Cause.findError(cause);
  if (failure._tag === "Success" && failure.success instanceof Error)
    return failure.success.message;
  return "Operation failed";
};
const isolated = new Proxy(core, {
  get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (typeof value !== "function") return value;
    return (...args: unknown[]) =>
      Effect.suspend(() => {
        const method = `core.${String(property)}`;
        const call = ++sequence;
        counts.set(method, (counts.get(method) ?? 0) + 1);
        void record({ phase: "call", call, method, request: args[0], count: counts.get(method) });
        const program = Effect.onExit(
          Effect.flatMap(
            delay ? Effect.sleep(delay) : Effect.void,
            (): Effect.Effect<unknown, unknown> => {
              if (failOnce.delete(method))
                return Effect.fail(
                  new ProviderUnavailable({ message: `Fixture fail-once: ${method}` }),
                );
              return value.apply(target, args);
            },
          ),
          (exit) =>
            Effect.promise(() =>
              record(
                Exit.isSuccess(exit)
                  ? { phase: "success", call, method }
                  : { phase: "failure", call, method, error: describeFailure(exit.cause) },
              ),
            ),
        );
        return ignoreAbort ? Effect.uninterruptible(program) : program;
      });
  },
});
const unsupportedIntegration = async (): Promise<never> => {
  throw new Error(unsupportedMessage);
};

await mkdir("tmp/tui-interaction-audit", { recursive: true });
await record({ phase: "start", failOnce: [...failOnce], delay, ignoreAbort });
if (errors.length) throw errors[0];
const stateDirectory = await mkdtemp(join(tmpdir(), "sktui-interaction-state-"));
try {
  process.env.SKCTL_STATE_DIR = join(stateDirectory, "state");
  process.env.SKTUI_UPDATE_SCHEDULE_DIR = join(stateDirectory, "schedule");
  process.env.XDG_CONFIG_HOME = join(stateDirectory, "config");
  const renderer = await createCliRenderer({
    screenMode: "alternate-screen",
    exitOnCtrlC: false,
    useMouse: true,
    consoleMode: "disabled",
  });
  renderer.on("focused_renderable", (target) => {
    void record({ phase: "focus", id: target && "id" in target ? target.id : undefined });
  });
  await runTui(
    { cwd: "/virtual/project" },
    {
      renderer,
      core: isolated,
      integrations: {
        inspect: unsupportedIntegration,
        connect: unsupportedIntegration,
        disconnect: unsupportedIntegration,
      },
    },
  );
} catch (error) {
  errors.unshift(error);
}
await record({ phase: "exit", counts: Object.fromEntries(counts) });
await rm(stateDirectory, { recursive: true, force: true }).catch((error) => errors.push(error));
if (errors.length) throw errors[0];

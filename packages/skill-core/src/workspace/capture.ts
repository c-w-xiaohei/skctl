import { lstat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Effect, Result } from "effect";
import type { ConfigDeclarationOwner, DeclarationProvenance } from "../config/schema";
import type { Diagnostic } from "../shared";
import type { ManagedAgentView } from "../catalog/domain.schema";
import type { WorkspaceView } from "./domain.schema";
import {
  resolveCollections,
  resolveCollectionUse,
  reachableCollections,
  skillAddressKey,
  type CollectionContribution,
  type ResolvedCollections,
  type MemberOriginPath,
} from "../collection/graph";
import { SourceNotFound } from "../source/errors";
import {
  mergeCollectionUseEntries,
  resolveSkillUseEntries,
  type SkillResolution,
} from "../collection/disclosure";
import { parseQualifiedName } from "../collection/names";
import { canonicalLocalOrigin, canonicalRemoteOrigin } from "../source/identity";
import { State } from "../storage/state";
import type { InstalledMaterialization, PrivateState } from "../storage/schema";
import type { SourceNetwork } from "../source/domain.schema";
import {
  agentDocumentText,
  decodeConfigDocument,
  document,
  invalidConfig,
  pointerSegment,
  rejectDuplicates,
  type DocumentFailure,
} from "../config/document";
import {
  type AgentConfigDocument,
  type ConfigDocument,
  type ReusableConfigDocument,
} from "../config/schema";
import {
  agentConfigFile,
  configInputs,
  resolveProjectRoot,
  userConfigFile,
} from "../config/inputs";
import {
  cachedConfig,
  contributedCollection,
  contributedSourceBindings,
  installedCollectionInputs,
  publicSource,
  sourceView,
} from "../config/bindings";
import type { InternalSourceBinding } from "../source/identity";
import { ConfigConflict, ConfigInvalid } from "../config/errors";
import { identityDocuments, sameReview } from "../config/identity";
import { WorkspaceEnv } from "../runtime/environment";

export interface WorkspaceCapture {
  readonly state: PrivateState;
  readonly declarations: readonly CollectionContribution[];
  readonly resolved: ResolvedCollections;
  readonly sources: ReadonlyMap<string, InternalSourceBinding>;
  /** Raw per-scope documents before merge or winner selection: the projection drops shadowed registrations a write must still see. */
  readonly agents: readonly {
    readonly level: ConfigDeclarationOwner["level"];
    readonly file: string;
    readonly value: AgentConfigDocument;
  }[];
  /** Maintenance validates this evidence and never re-reads, so no external edit can detach the coherence proof from the dependency surface. */
  readonly agentEvidence: readonly AgentFileEvidence[];
  /** Frozen user policy, absent on an invalid user capture. Never projected publicly. */
  readonly network?: SourceNetwork;
}

export type AgentFileEvidence = {
  readonly level: ConfigDeclarationOwner["level"];
  readonly file: string;
} & (
  | { readonly status: "missing" }
  | { readonly status: "failed"; readonly error: DocumentFailure }
  | { readonly status: "success"; readonly text: string }
);

const networkFrom = (value: ConfigDocument): SourceNetwork => Object.freeze({ ...value.network });

// The document read below owns diagnostics for unreadable files.
const statProbe = (path: string) => Effect.promise(() => lstat(path).catch(() => undefined));

/** The caller owns the mutation lock for the entire declaration and state capture. */
export const readWorkspaceUnlocked = Effect.fnUntraced(function* (request?: {
  readonly globalOnly?: boolean;
  readonly remoteConfigOverride?: {
    readonly id: string;
    readonly commit: string;
    readonly value: ReusableConfigDocument;
  };
}) {
  const env = yield* WorkspaceEnv;
  const state = yield* State;
  const privateState = yield* state.read();
  const remoteConfigOverride = request?.remoteConfigOverride;
  const project = request?.globalOnly
    ? { root: resolve(env.cwd), resolution: "global-only" as const }
    : yield* resolveProjectRoot().pipe(
        // Degrade to a global-only read only when the host did not name a
        // project explicitly; an explicit directory stays authoritative.
        Effect.catchTag("PROJECT_NOT_FOUND", (error) =>
          env.project
            ? Effect.fail(error)
            : Effect.succeed({
                root: resolve(env.cwd),
                resolution: "global-only" as const,
              }),
        ),
      );
  const inputs = configInputs(env, project.resolution === "global-only" ? undefined : project.root);
  const configs: WorkspaceView["configs"][number][] = [];
  const sources = new Map<string, InternalSourceBinding>();
  const collections = new Set<string>();
  const collectionContributions: CollectionContribution[] = [];
  const configSources = new Set<string>();
  const use = new Set<string>();
  const useOwners: ConfigDeclarationOwner[] = [];
  const useDeclarations: {
    readonly collection: string;
    readonly owner: ConfigDeclarationOwner;
  }[] = [];
  // Invalid or unreadable settings never influence declaration validity:
  // they surface as diagnostics attributed to their own path.
  const agentDocuments: {
    readonly level: ConfigDeclarationOwner["level"];
    readonly file: string;
    readonly value: AgentConfigDocument;
    readonly use: ReadonlySet<string>;
  }[] = [];
  const integrationOwners: ConfigDeclarationOwner[] = [];
  let managed = false;
  const diagnostics: Diagnostic[] = [];
  let incomplete = false;
  let network: SourceNetwork | undefined;
  // Both unreadable hosts and declaration-invalid children invalidate the whole host.
  const rejectHost = (
    input: { level: ConfigDeclarationOwner["level"]; file: string },
    problem: Diagnostic,
    status: "invalid" | "unreadable",
  ) => {
    incomplete = true;
    diagnostics.push(problem);
    configs.push({
      level: input.level,
      file: { status, file: input.file, problem },
      direct: {
        sources: [],
        configSources: [],
        collections: [],
        collectionUse: [],
        integrations: [],
      },
      contributed: { sources: [], collections: [] },
    });
  };
  const agentEvidence: AgentFileEvidence[] = [];
  const captureAgentFile = (
    input: { level: ConfigDeclarationOwner["level"]; file: string },
    use: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      const file = agentConfigFile(env, input.level, project.root);
      const loaded = yield* Effect.result(agentDocumentText(file));
      if (Result.isFailure(loaded)) {
        const error = loaded.failure;
        agentEvidence.push({ level: input.level, file, status: "failed", error });
        const first = "diagnostics" in error ? error.diagnostics?.[0] : undefined;
        diagnostics.push({
          code: error._tag,
          severity: "warning",
          message: error.message,
          location: first?.location ?? { file },
          subject: {
            kind: "config",
            owner: { level: input.level, file, pointer: "" },
          },
        });
        return;
      }
      if (loaded.success === undefined) {
        agentEvidence.push({ level: input.level, file, status: "missing" });
        return;
      }
      agentEvidence.push({
        level: input.level,
        file,
        status: "success",
        text: loaded.success.text,
      });
      agentDocuments.push({ level: input.level, file, value: loaded.success.value, use });
    });
  for (const input of inputs) {
    const stat = yield* statProbe(input.file);
    const hostLoad = yield* Effect.result(document(input.file, input.level));
    if (Result.isFailure(hostLoad)) {
      const error = hostLoad.failure;
      const first = "diagnostics" in error ? error.diagnostics?.[0] : undefined;
      rejectHost(
        input,
        {
          code: error._tag,
          severity: "warning",
          message: error.message,
          location: first?.location ?? { file: input.file },
          subject: {
            kind: "config",
            owner: { level: input.level, file: input.file, pointer: "" },
          },
        },
        error._tag === "CONFIG_SYMLINK" ? "unreadable" : "invalid",
      );
      yield* captureAgentFile(input, new Set());
      continue;
    }
    const value = hostLoad.success;
    yield* captureAgentFile(input, new Set(value.use ?? []));
    if (input.level === "global") network = networkFrom(value);
    const file: WorkspaceView["configs"][number]["file"] = stat
      ? { status: "valid", file: input.file }
      : { status: "missing", file: input.file };
    let bindingError: ConfigInvalid | undefined;
    const reusableConfigs = new Map<
      string,
      {
        readonly value: ReusableConfigDocument;
        readonly sources: ReadonlyMap<string, InternalSourceBinding>;
      }
    >();
    // Only declaration-invalid child bytes are contained here; graph errors still surface.
    for (const [id, binding] of Object.entries(value.configSources ?? {})) {
      const error = yield* Effect.gen(function* () {
        const override = remoteConfigOverride?.id === id ? remoteConfigOverride : undefined;
        if (override && !decodeConfigDocument(override.value, "reusable"))
          return yield* invalidConfig(input.file, "Invalid reusable Config override");
        const reusable =
          binding.kind === "local"
            ? yield* document(
                join(
                  yield* canonicalLocalOrigin(binding.path, dirname(input.file)),
                  binding.root,
                  "config.jsonc",
                ),
                "reusable",
              )
            : override
              ? override.value
              : privateState.configs[id]
                ? yield* cachedConfig(id, privateState)
                : undefined;
        if (reusable)
          reusableConfigs.set(id, {
            value: reusable,
            sources: yield* contributedSourceBindings(
              id,
              binding,
              input.file,
              reusable,
              input.level,
              override?.commit ?? privateState.configs[id]?.commit,
            ),
          });
      }).pipe(Effect.catchTag("CONFIG_INVALID", (error) => Effect.succeed(error)));
      if (error) {
        bindingError = invalidConfig(
          input.file,
          error.message,
          `/configSources/${pointerSegment(id)}`,
          (error.diagnostics ?? []).map((diagnostic) => ({
            message: diagnostic.message,
            ...(diagnostic.location?.file ? { file: diagnostic.location.file } : {}),
            ...(diagnostic.location?.pointer ? { pointer: diagnostic.location.pointer } : {}),
          })),
        );
        break;
      }
    }
    if (bindingError) {
      const first = bindingError.diagnostics?.[0];
      rejectHost(
        input,
        {
          code: bindingError._tag,
          severity: "warning",
          message: bindingError.message,
          location: first?.location ?? { file: input.file },
          ...(first?.related ? { related: first.related } : {}),
          subject: {
            kind: "config",
            owner: { level: input.level, file: input.file, pointer: "" },
          },
        },
        "invalid",
      );
      continue;
    }
    const directSources = [];
    for (const [id, item] of Object.entries(value.sources ?? {}).sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      const source = yield* sourceView(id, item, input.file, input.level);
      if (sources.has(source.id))
        return yield* new ConfigConflict({
          message: `Source is declared more than once: ${source.id}`,
        });
      sources.set(source.id, source);
      directSources.push({
        ...publicSource(source),
        ...(source.ref ? { trackedRef: source.ref } : {}),
        ref: { id, owner: { level: input.level, file: input.file, pointer: `/sources/${id}` } },
      });
    }
    for (const id of Object.keys(value.collections ?? {})) {
      yield* parseQualifiedName(id);
      if (collections.has(id))
        return yield* new ConfigConflict({
          message: `Collection is declared more than once: ${id}`,
        });
      collections.add(id);
      collectionContributions.push({
        id,
        declaration: value.collections![id]!,
        owner: { level: input.level, file: input.file, pointer: `/collections/${id}` },
      });
    }
    for (const id of value.use ?? []) {
      yield* parseQualifiedName(id);
      use.add(id);
      const owner = { level: input.level, file: input.file, pointer: "/use" } as const;
      useOwners.push(owner);
      useDeclarations.push({ collection: id, owner });
    }
    managed ||= value.agents?.opencode === "managed";
    if (value.agents?.opencode === "managed")
      integrationOwners.push({
        level: input.level,
        file: input.file,
        pointer: "/agents/opencode",
      });
    const configSourceViews = [];
    for (const [configId, binding] of Object.entries(value.configSources ?? {})) {
      yield* parseQualifiedName(configId);
      if (configSources.has(configId))
        return yield* new ConfigConflict({
          message: `Config Source is declared more than once: ${configId}`,
        });
      configSources.add(configId);
      const applied =
        remoteConfigOverride?.id === configId
          ? remoteConfigOverride
          : privateState.configs[configId];
      // A Remote Config Source is valid before adoption and contributes no bytes yet.
      const prepared = reusableConfigs.get(configId);
      const hostOwner: ConfigDeclarationOwner = {
        level: input.level,
        file: input.file,
        pointer: `/configSources/${configId}`,
      };
      const localFile =
        binding.kind === "local"
          ? join(
              yield* canonicalLocalOrigin(binding.path, dirname(input.file)),
              binding.root,
              "config.jsonc",
            )
          : undefined;
      const declarationOwner = (pointer: string): DeclarationProvenance => ({
        level: input.level,
        ...(localFile ? { file: localFile } : {}),
        pointer,
        namespace: binding.kind === "local" ? configId : `${configId}@${applied?.commit}`,
      });
      const contributedSources = [];
      for (const id of Object.keys(prepared?.value.sources ?? {})) {
        const contribution = {
          configSource: hostOwner,
          declaration: declarationOwner(`/sources/${id}`),
        };
        const namespaced = yield* parseQualifiedName(id);
        const source = {
          ...prepared!.sources.get(`${configId}/${namespaced}`)!,
          provenance: contribution.declaration,
          contribution,
        };
        if (sources.has(source.id))
          return yield* new ConfigConflict({
            message: `Source is declared more than once: ${source.id}`,
          });
        sources.set(source.id, source);
        contributedSources.push(publicSource(source));
      }
      const contributedCollections = [];
      for (const [id, declaration] of Object.entries(prepared?.value.collections ?? {})) {
        const namespaced = `${configId}/${yield* parseQualifiedName(id)}`;
        if (collections.has(namespaced))
          return yield* new ConfigConflict({
            message: `Collection is declared more than once: ${namespaced}`,
          });
        collections.add(namespaced);
        const provenance = declarationOwner(`/collections/${id}`);
        const owner: ConfigDeclarationOwner = {
          ...hostOwner,
          pointer: `/configSources/${configId}/collections/${id}`,
          namespace: provenance.namespace,
          contribution: { configSource: hostOwner, declaration: provenance },
        };
        collectionContributions.push({
          id: namespaced,
          declaration: yield* contributedCollection(configId, declaration),
          owner,
        });
        contributedCollections.push({ id: namespaced, owner });
      }
      configSourceViews.push({
        id: configId,
        owner: hostOwner,
        binding,
        adoption:
          binding.kind === "local"
            ? { status: "live" as const }
            : applied
              ? { status: "adopted" as const, commit: applied.commit }
              : { status: "not-adopted" as const },
        contributed: {
          sources: contributedSources.sort((left, right) => left.id.localeCompare(right.id)),
          collections: contributedCollections,
        },
      });
    }
    const directConfigSources = [];
    for (const { binding, ...view } of [...configSourceViews].sort((left, right) =>
      left.id.localeCompare(right.id),
    )) {
      directConfigSources.push({
        ...view,
        binding:
          binding.kind === "local"
            ? {
                kind: "local" as const,
                path: yield* canonicalLocalOrigin(binding.path, dirname(input.file)),
                root: binding.root,
              }
            : {
                kind: binding.kind,
                origin: yield* canonicalRemoteOrigin(
                  binding.kind === "github" && binding.owner && binding.repository
                    ? `https://github.com/${binding.owner}/${binding.repository}`
                    : binding.origin,
                ),
                root: binding.root,
                ref: binding.ref,
              },
      });
    }
    configs.push({
      level: input.level,
      file,
      direct: {
        sources: directSources,
        configSources: directConfigSources,
        collections: Object.keys(value.collections ?? {})
          .sort()
          .map((id) => ({
            id,
            owner: { level: input.level, file: input.file, pointer: `/collections/${id}` },
          })),
        collectionUse: [...(value.use ?? [])].sort().map((collection) => ({
          collection,
          owner: { level: input.level, file: input.file, pointer: "/use" },
        })),
        integrations:
          value.agents?.opencode === "managed"
            ? [
                {
                  kind: "opencode" as const,
                  owner: { level: input.level, file: input.file, pointer: "/agents/opencode" },
                },
              ]
            : [],
      },
      contributed: {
        sources: configSourceViews
          .flatMap((config) => config.contributed.sources)
          .sort((left, right) => left.id.localeCompare(right.id)),
        collections: configSourceViews
          .flatMap((config) => config.contributed.collections.map((collection) => collection.id))
          .sort((left, right) => left.localeCompare(right)),
      },
    });
  }
  // A renamed default directory is not a new empty library. Report paths only;
  // never read, migrate or merge the previous installation during capture.
  if (!incomplete && !sources.size && !privateState.installed.length) {
    const globalFile = userConfigFile(env);
    const previous = [
      ...(!env.userConfigPath && basename(dirname(globalFile)) === "skctl"
        ? [join(dirname(dirname(globalFile)), "skill-cli", "config.jsonc")]
        : []),
      ...(!process.env.SKCTL_STATE_DIR && basename(state.root) === "skctl"
        ? [join(dirname(state.root), "skill-cli", "state.json")]
        : []),
      ...(project.resolution !== "global-only"
        ? [join(project.root, "skill-cli.jsonc"), join(project.root, "skill-cli.local.jsonc")]
        : []),
    ];
    const found: string[] = [];
    for (const file of previous) {
      const stat = yield* Effect.tryPromise({
        try: () =>
          lstat(file).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
            throw error;
          }),
        catch: () => new ConfigInvalid({ message: "Previous installation cannot be inspected" }),
      });
      if (stat?.isFile() && !stat.isSymbolicLink()) found.push(file);
    }
    if (found.length)
      diagnostics.push({
        code: "PREVIOUS_DATA_FOUND",
        severity: "warning",
        message: `Previous installation data exists at:\n${found.join("\n")}\nIt has not been imported into the current configuration or state directory.`,
        suggestion:
          "Review the original files and restore them without overwriting existing data. Do not reinstall or initialize over them.",
      });
  }
  // Installation verdicts are memoized per target and shared by the orphan
  // diagnostics and the projection below, both consuming the same pure merge.
  const skillResolutionCache = new Map<string, SkillResolution>();
  const resolveSkillTarget = (target: { readonly source: string; readonly path: string }) => {
    const key = skillAddressKey(target);
    const cached = skillResolutionCache.get(key);
    if (cached) return cached;
    const installed = privateState.installed.find(
      (item) => item.source === target.source && item.path === target.path,
    );
    const owner = installed ? sources.get(installed.source) : undefined;
    const verdict: SkillResolution =
      installed && owner && owner.bindingDigest === installed.bindingDigest
        ? {
            status: "healthy",
            ...(installed.description ? { description: installed.description } : {}),
          }
        : !installed
          ? { status: "not-installed" }
          : !owner
            ? { status: "source-missing" }
            : { status: "drifted" };
    skillResolutionCache.set(key, verdict);
    return verdict;
  };
  const disclosureDocuments = agentDocuments.map((agent) => ({
    level: agent.level,
    file: agent.file,
    use: agent.use,
    collections: agent.value.collections ?? {},
    skills: agent.value.skills ?? {},
  }));
  const skillResolutionResult = resolveSkillUseEntries(disclosureDocuments, resolveSkillTarget);
  const orphanKey = (file: string, alias: string) => JSON.stringify([file, alias]);
  const skillOrphansByKey = new Map(
    skillResolutionResult.orphans.map((orphan) => [orphanKey(orphan.file, orphan.alias), orphan]),
  );
  for (const agent of agentDocuments) {
    for (const id of Object.keys(agent.value.collections ?? {})) {
      if (agent.use.has(id)) continue;
      diagnostics.push({
        code: "USE_SETTING_ORPHANED",
        severity: "warning",
        message: `Collection "${id}" has disclosure settings without a Use declaration at ${agent.level} scope in ${agent.file}`,
        location: { file: agent.file, pointer: `/collections/${pointerSegment(id)}` },
      });
    }
    for (const alias of Object.keys(agent.value.skills ?? {})) {
      const orphan = skillOrphansByKey.get(orphanKey(agent.file, alias));
      if (!orphan) continue;
      diagnostics.push({
        code: "USE_SETTING_ORPHANED",
        severity: "warning",
        message: `Skill entry "${alias}" in ${orphan.file} cannot be resolved: ${orphan.reason === "not-installed" ? "the target is not installed" : orphan.reason === "source-missing" ? "the owning Source is missing" : "the owning Source binding has drifted"}`,
        location: { file: orphan.file, pointer: orphan.pointer },
      });
    }
  }
  for (const conflict of skillResolutionResult.conflicts) {
    diagnostics.push({
      code: "USE_SETTING_ORPHANED",
      severity: "warning",
      message: `Skill entry "${conflict.alias}" is registered for conflicting targets: the effective target ${conflict.winner.target.source}/${conflict.winner.target.path} comes from ${conflict.winner.file}, and the conflicting registration in ${conflict.losers.join(", ")} is ignored entirely.`,
      location: { file: conflict.winner.file, pointer: conflict.pointer },
      related: conflict.losers.map((file) => ({
        message: `Conflicting registration of "${conflict.alias}" is ignored`,
        file,
        pointer: conflict.pointer,
      })),
    });
  }
  const resolved = incomplete
    ? undefined
    : yield* resolveCollections(
        collectionContributions,
        installedCollectionInputs(privateState, sources),
      );
  const collectionsView = resolved
    ? [...resolved.members.entries()]
        .map(([id, members]) => {
          const declaredContributions = collectionContributions.filter(
            (item) => item.id === id && item.owner,
          );
          const declarationOwner = declaredContributions[0]?.owner;
          const ownerFor = (pointer: string) => {
            // Unreachable when the graph resolved: every resolved id has a contribution.
            if (!declarationOwner) throw new Error("Declared Collection owner is unavailable");
            return { ...declarationOwner, pointer: `${declarationOwner.pointer}/${pointer}` };
          };
          return {
            id,
            ...(declaredContributions[0]?.declaration.description
              ? { description: declaredContributions[0].declaration.description }
              : {}),
            ...(declaredContributions[0]?.declaration.instructions !== undefined
              ? { instructions: declaredContributions[0].declaration.instructions }
              : {}),
            declared: declaredContributions.map((item) => item.owner!),
            repository: {
              derived: [...(resolved.origins.get(id)?.values() ?? [])].some((paths) =>
                paths.some((path) => path.kind === "repository-derived"),
              ),
              producers: [...(resolved.origins.get(id)?.values() ?? [])]
                .flatMap((paths) => paths)
                .filter(
                  (path): path is Extract<MemberOriginPath, { kind: "repository-derived" }> =>
                    path.kind === "repository-derived",
                )
                .map((path) => ({ source: path.source, path: path.path }))
                .sort(
                  (left, right) =>
                    left.source.localeCompare(right.source) || left.path.localeCompare(right.path),
                ),
            },
            members: [...members.entries()].map(([name, address]) => ({
              name,
              address,
              paths: resolved.origins.get(id)?.get(name) ?? [],
            })),
            references: Object.entries(resolved.references.get(id) ?? {})
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([name, reference]) => ({
                name,
                ...reference,
                owner: ownerFor(`references/${name}`),
              })),
            links: (declaredContributions[0]?.declaration.links ?? []).map((collection, index) => ({
              collection,
              owner: ownerFor(`links/${index}`),
            })),
          };
        })
        .sort((left, right) => left.id.localeCompare(right.id))
    : [];
  const selected = resolved ? resolveCollectionUse(resolved, [...use].sort()) : undefined;
  const ownerKey = (owner: ConfigDeclarationOwner) =>
    JSON.stringify([owner.level, owner.file, owner.pointer, owner.namespace]);
  const exposurePathsFor = (collection: string) => {
    if (!resolved || !selected?.complete) return [];
    const paths: {
      readonly owner: ConfigDeclarationOwner;
      readonly segments: readonly {
        readonly collection: string;
        readonly reference?: { readonly name: string; readonly target: string };
      }[];
    }[] = [];
    for (const declaration of useDeclarations) {
      const visit = (
        current: string,
        segments: readonly {
          readonly collection: string;
          readonly reference?: { readonly name: string; readonly target: string };
        }[],
        ancestors: ReadonlySet<string>,
      ) => {
        if (current === collection) paths.push({ owner: declaration.owner, segments });
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(current);
        for (const [name, reference] of Object.entries(resolved.references.get(current) ?? {}).sort(
          ([left], [right]) => left.localeCompare(right),
        )) {
          if (nextAncestors.has(reference.collection)) continue;
          visit(
            reference.collection,
            [
              ...segments,
              {
                collection: reference.collection,
                reference: { name, target: reference.collection },
              },
            ],
            nextAncestors,
          );
        }
      };
      visit(declaration.collection, [{ collection: declaration.collection }], new Set());
    }
    return [
      ...new Map(
        paths.map((path) => [JSON.stringify([ownerKey(path.owner), path.segments]), path]),
      ).values(),
    ].sort((left, right) =>
      JSON.stringify([ownerKey(left.owner), left.segments]).localeCompare(
        JSON.stringify([ownerKey(right.owner), right.segments]),
      ),
    );
  };
  const managementCollections = reachableCollections(
    collectionsView,
    selected?.complete ? [...selected.members.keys()] : [],
  );
  const installedSkills = privateState.installed
    .map((item) => {
      const owner = sources.get(item.source);
      const collectionEntries = resolved
        ? collectionsView.flatMap((collection) =>
            collection.members
              .filter(
                (member) =>
                  member.address.source === item.source && member.address.path === item.path,
              )
              .map((member) => ({ id: collection.id, entry: member.name, paths: member.paths })),
          )
        : [];
      const selectorViews = selected?.complete
        ? {
            status: "complete" as const,
            values: collectionEntries
              .filter((entry) => managementCollections.has(entry.id))
              .map((entry) => ({
                selector: `${entry.id}:${entry.entry}`,
                collection: entry.id,
                entry: entry.entry,
                paths: entry.paths,
                exposurePaths: exposurePathsFor(entry.id),
                useOwners: useDeclarations
                  .filter((declaration) => declaration.collection === entry.id)
                  .map((declaration) => declaration.owner),
              }))
              .sort((left, right) => left.selector.localeCompare(right.selector)),
          }
        : { status: "unavailable" as const };
      const selectors =
        selectorViews.status === "complete"
          ? selectorViews.values.map((entry) => entry.selector).sort()
          : [];
      const health = owner
        ? owner.bindingDigest === item.bindingDigest
          ? "healthy"
          : "drifted"
        : incomplete
          ? "unresolved-config"
          : "missing";
      return {
        address: { source: item.source, path: item.path },
        name: item.name,
        description: item.description,
        owner: {
          source: item.source,
          health,
          ...(item.kind === "local"
            ? { relevantLocalRoot: item.root }
            : item.adoptedRevision
              ? { relevantRemoteRevision: item.adoptedRevision }
              : {}),
        },
        ...(health === "healthy" && owner ? { source: publicSource(owner) } : {}),
        collections: collectionEntries,
        selectors,
        selectorViews,
        ...(selectors[0] ? { primary: selectors[0] } : {}),
        aliases: selectors.slice(1),
        problems:
          health === "healthy"
            ? []
            : [
                {
                  code: "CONFIG_INVALID",
                  severity: "warning" as const,
                  message: `Installed Skill owner is ${health}`,
                  subject: {
                    kind: "installed-skill" as const,
                    address: { source: item.source, path: item.path },
                  },
                },
              ],
      } as const;
    })
    .sort(
      (a, b) =>
        a.address.source.localeCompare(b.address.source) ||
        a.address.path.localeCompare(b.address.path),
    );
  const agentReasons = incomplete
    ? diagnostics
    : !selected?.complete
      ? [
          {
            code: "CONFIG_INVALID",
            severity: "warning" as const,
            message: selected?.reason ?? "Collection Use is incomplete",
          },
        ]
      : [];
  const agent: ManagedAgentView = {
    status: agentReasons.length ? "unavailable" : "available",
    integration: integrationOwners,
    use: useOwners,
    reasons: agentReasons,
    catalog: agentReasons.length
      ? []
      : installedSkills
          .filter((item) => item.owner.health === "healthy" && item.primary && item.source)
          .map((item) => ({
            selector: item.primary!,
            name: item.name,
            description: item.description,
            aliases: item.aliases,
          }))
          .sort((left, right) => left.selector.localeCompare(right.selector)),
  };
  if (managed)
    diagnostics.push({
      code: "LEGACY_MANAGED_IGNORED",
      severity: "info",
      message:
        "agents.opencode is deprecated and no longer controls catalog access. Manage host entries with integration connect/disconnect.",
    });
  const useEntries = incomplete
    ? { collections: [], skills: [] }
    : {
        collections: mergeCollectionUseEntries(
          disclosureDocuments,
          useDeclarations,
          new Map(
            collectionContributions
              .filter((item) => item.declaration.description !== undefined)
              .map((item) => [item.id, item.declaration.description!] as const),
          ),
        ),
        skills: skillResolutionResult.entries,
      };
  const view: WorkspaceView = {
    project,
    configs,
    effective: incomplete
      ? {
          status: "unavailable",
          reasons: diagnostics,
          sources: [...sources.values()].map(publicSource).sort((a, b) => a.id.localeCompare(b.id)),
          collections: [...collections].sort(),
          agent,
        }
      : {
          status: "complete",
          sources: [...sources.values()].map(publicSource).sort((a, b) => a.id.localeCompare(b.id)),
          collections: [...collections].sort(),
          use: [...use].sort(),
          useEntries,
          managed,
          collectionsView,
          agent,
        },
    installedSkills,
    diagnostics,
  };
  const capture: WorkspaceCapture = {
    state: privateState,
    declarations: collectionContributions,
    resolved: resolved ?? (yield* resolveCollections([], [])),
    sources,
    agents: agentDocuments,
    agentEvidence,
    network,
  };
  return { view, diagnostics: view.diagnostics, capture };
});

/** Reads the workspace under the mutation lock. */
export const readWorkspace = Effect.fnUntraced(function* () {
  const state = yield* State;
  return yield* state.withLock(readWorkspaceUnlocked());
});

/** A binding and its policy come from the same coherent declaration/state capture. */
export const captureSource = Effect.fnUntraced(function* (id: string) {
  const { view, capture, diagnostics } = yield* readWorkspace();
  if (view.effective.status !== "complete" || !capture.network)
    return yield* new ConfigInvalid({ message: "Configuration is incomplete", diagnostics });
  const binding = capture.sources.get(id);
  if (!binding) {
    if (capture.state.installed.some((item) => item.source === id))
      return yield* new ConfigConflict({ message: "Installed Skill owner is missing" });
    return yield* new SourceNotFound({ message: `Source not found: ${id}` });
  }
  return { ...capture, binding, network: capture.network, diagnostics, view };
});
export type SourceCapture = Effect.Success<ReturnType<typeof captureSource>>;

export const captureConfigSource = Effect.fnUntraced(function* (id: string) {
  const { view, capture, diagnostics } = yield* readWorkspace();
  if (!capture.network)
    return yield* new ConfigInvalid({ message: "User network policy is unavailable" });
  const source = view.configs
    .flatMap((item) => item.direct.configSources)
    .find((item) => item.id === id);
  if (!source) return yield* new SourceNotFound({ message: `Config Source not found: ${id}` });
  return { source, state: capture.state, network: capture.network, workspace: view, diagnostics };
});
export type ConfigSourceCapture = Effect.Success<ReturnType<typeof captureConfigSource>>;

/** Callers must hold the mutation lock; operation-specific work stays with the caller. */
export const captureWorkspaceEvidence = Effect.fnUntraced(function* () {
  const workspace = yield* readWorkspaceUnlocked();
  const stateService = yield* State;
  const evidence =
    workspace.view.effective.status === "complete"
      ? yield* identityDocuments(workspace.view, workspace.capture.state, stateService.root)
      : { documents: [], baseline: "incomplete", readSet: [], agentDocuments: [] };
  if (workspace.view.effective.status === "complete") {
    const rechecked = yield* readWorkspaceUnlocked();
    if (!sameReview(workspace.view, rechecked.view))
      return yield* new ConfigConflict({ message: "Workspace changed during capture" });
  }
  return { workspace, evidence };
});

/** Validates purely from the capture's own evidence — never re-reading, so the verdict covers the same bytes the projection consumed. */
export const assertDisclosureSettingsCoherent = Effect.fnUntraced(function* (
  capture: WorkspaceCapture,
) {
  for (const evidence of capture.agentEvidence) {
    if (evidence.status === "missing") continue;
    if (evidence.status === "failed") return yield* Effect.fail(evidence.error);
    // Parsing collapses duplicate keys silently; check the capture-time text.
    yield* rejectDuplicates(evidence.text, evidence.file);
  }
});

/** Derives v1 evidence from the current declaration capture; it never acquires a source. */
export const migrateLegacyInstalled = Effect.fnUntraced(function* (
  state: PrivateState,
  capturedSources?: WorkspaceCapture["sources"],
) {
  if (state.installed.every((item) => item.identityEvidence.status === "known"))
    return state.installed;
  const sources =
    capturedSources ??
    (yield* readWorkspaceUnlocked().pipe(
      Effect.map(({ capture }) => capture.sources),
      Effect.catch(() => Effect.succeed(undefined)),
    ));
  return state.installed.map<InstalledMaterialization>((item) => {
    if (item.identityEvidence.status === "known") return item;
    const owner = sources?.get(item.source);
    if (!owner || owner.bindingDigest !== item.bindingDigest) return item;
    return {
      ...item,
      identityEvidence: {
        status: "known",
        canonicalOrigin: owner.origin,
        originRelativeSkillRoot: [owner.root, item.path].filter(Boolean).join("/"),
      },
    };
  });
});

import { join } from "node:path";
import { Effect, Schema } from "effect";
import { FileSystem } from "effect/FileSystem";
import { CleanupFailed, InvalidArgument } from "../../errors";
import { WriteFailed } from "../../storage/errors";
import {
  DuplicateSkillName,
  PinnedCommitUnavailable,
  ProviderIntegrityFailed,
  ProviderUnavailable,
  ResourceNotFound,
  SourceNotFound,
} from "../errors";
import { ConfigConflict } from "../../config/errors";
import { SkillNotFound } from "../../installed/errors";
import type { DiscoveredSkillCandidate, SourceBindingView, SourceNetwork } from "../domain.schema";
import type { Diagnostic } from "../../shared";
import { withRepository } from "./remote/cache";
import type { OnlineRevision } from "./remote/types";
import { sourceCheckBudgetMs, sourceContentBudgetMs } from "./remote/network";
import {
  candidateMarkers,
  collectCandidate,
  joinSourcePath,
  requiredBlob,
  skillTree,
  sourceTree,
  validateSkillPaths,
  listFiles,
} from "./skills";
import { discoverLocal, inspectLocal, localBoundary, localStat, readLocalFile } from "./local";
import { prepareRemote, type PreparedSkill } from "./prepare";
import { previewFiles } from "./preview";
import { decodeStrictText, textLimit, type SkillMetadata } from "../../content/text";
import { gitTreeIdentitySchema } from "../schema";
import { assertPath } from "../../storage/files";

/** Only the captured user policy supplies a proxy. The transport comes from SourceEnv. */
export interface SourceContext extends SourceNetwork {
  readonly binding: SourceBindingView;
}

export const installedEvidenceSchema = Schema.Struct({
  path: Schema.String,
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  tree: Schema.optionalKey(gitTreeIdentitySchema),
  revision: Schema.optionalKey(Schema.String),
});
export type InstalledEvidence = Readonly<typeof installedEvidenceSchema.Type>;

type Target = OnlineRevision | { readonly retained: true };

const remote = Effect.fnUntraced(function* (
  { binding, proxy }: SourceContext,
  budgetMs = sourceContentBudgetMs,
) {
  if (binding.kind === "local" || !binding.ref)
    return yield* new InvalidArgument({ message: "Expected remote binding" });
  return { origin: binding.origin, ref: binding.ref, kind: binding.kind, proxy, budgetMs };
});

const uniqueNames = Effect.fnUntraced(function* (candidates: readonly { name: string }[]) {
  const names = new Set<string>();
  for (const item of candidates) {
    if (names.has(item.name))
      return yield* new DuplicateSkillName({ message: `Duplicate Skill name: ${item.name}` });
    names.add(item.name);
  }
});

export const discoverSource = Effect.fnUntraced(function* (context: SourceContext) {
  if (context.binding.kind === "local") {
    const result = yield* discoverLocal(context.binding);
    yield* uniqueNames(result.candidates);
    return { ...result, version: undefined };
  }
  return yield* withRepository(yield* remote(context), (repository) =>
    Effect.gen(function* () {
      const version = yield* repository.revision({ current: true });
      const boundary = yield* sourceTree(version, context.binding.root);
      const markers = yield* candidateMarkers(version, boundary);
      const bytes = yield* version.blobs(markers.map((marker) => marker.oid));
      const candidates: DiscoveredSkillCandidate[] = [];
      const diagnostics: Diagnostic[] = [];
      for (const marker of markers) {
        yield* collectCandidate(
          candidates,
          diagnostics,
          marker.path,
          joinSourcePath(marker.path, "SKILL.md"),
          yield* requiredBlob(bytes, marker.oid),
        );
      }
      yield* uniqueNames(candidates);
      return { candidates, diagnostics, version: version.version };
    }),
  );
});

const compare = Effect.fnUntraced(function* (
  context: SourceContext,
  installed: readonly InstalledEvidence[],
  target: Target = { current: true },
) {
  const changed: string[] = [],
    removed: string[] = [],
    unchanged: string[] = [];
  const metadata = new Map<string, SkillMetadata>();
  const comparison = { changed, removed, unchanged, metadata };
  if (!installed.length) return { ...comparison, version: undefined };
  if (context.binding.kind === "local") {
    for (const item of installed) {
      const current = yield* inspectLocal(context.binding, item.path);
      if (current.status !== "present") removed.push(item.path);
      else {
        metadata.set(item.path, { name: current.name, description: current.description });
        (current.name === item.name && current.description === item.description
          ? unchanged
          : changed
        ).push(item.path);
      }
    }
    return { ...comparison, version: undefined };
  }
  const result = yield* withRepository(yield* remote(context, sourceCheckBudgetMs), (repository) =>
    Effect.gen(function* () {
      const version = yield* repository.revision(target);
      if (!version) return undefined;
      const boundary = yield* sourceTree(version, context.binding.root);
      for (const item of installed) {
        const current = yield* skillTree(version, boundary, item.path);
        if (!current) {
          removed.push(item.path);
          continue;
        }
        let previous = item.tree?.objectId;
        if (!previous) {
          if (!item.revision)
            return yield* new PinnedCommitUnavailable({
              message: "Installed Skill lacks exact comparison evidence",
            });
          const old = yield* repository.revision({
            commit: item.revision,
            offline: "retained" in target,
          });
          if (!old) return undefined;
          previous = yield* skillTree(old, yield* sourceTree(old, context.binding.root), item.path);
          if (!previous)
            return yield* new ProviderIntegrityFailed({
              message: "Installed comparison Root is unavailable",
            });
        }
        (previous === current ? unchanged : changed).push(item.path);
      }
      return { ...comparison, version: version.version };
    }),
  );
  if (!result && !("retained" in target))
    return yield* new PinnedCommitUnavailable({
      message: "Exact comparison revision is unavailable",
    });
  return result;
});

type Comparison = ReturnType<typeof compare>;
export function compareSource(
  context: SourceContext,
  installed: readonly InstalledEvidence[],
  target?: OnlineRevision,
): Effect.Effect<
  NonNullable<Effect.Success<Comparison>>,
  Effect.Error<Comparison>,
  Effect.Services<Comparison>
>;
export function compareSource(...args: Parameters<typeof compare>): Comparison;
export function compareSource(...args: Parameters<typeof compare>) {
  return compare(...args);
}

export const withPreparedSkills = Effect.fnUntraced(function* <A, E, R>(
  context: SourceContext,
  paths: readonly string[],
  revision: string | undefined,
  use: (skills: readonly PreparedSkill[]) => Effect.Effect<A, E, R>,
) {
  yield* validateSkillPaths(paths);
  if (!paths.length) return yield* new InvalidArgument({ message: "Select at least one Skill" });
  if (context.binding.kind === "local") {
    if (revision) return yield* new InvalidArgument({ message: "Local Source has no revision" });
    const prepared: PreparedSkill[] = [];
    for (const path of paths) {
      const found = yield* Effect.interruptible(inspectLocal(context.binding, path));
      if (found.status !== "present")
        return yield* new SkillNotFound({ message: "Local Skill is unavailable" });
      prepared.push({
        kind: "local",
        path,
        directory: found.root,
        name: found.name,
        description: found.description,
      });
    }
    return yield* use(prepared);
  }
  if (!revision)
    return yield* new InvalidArgument({ message: "Remote Source requires an exact revision" });
  const fs = yield* FileSystem;
  return yield* Effect.acquireUseRelease(
    fs
      .makeTempDirectory({ prefix: "skctl-prepare-" })
      .pipe(
        Effect.mapError(
          () => new WriteFailed({ message: "Cannot create Skill staging directory" }),
        ),
      ),
    (stage) =>
      Effect.gen(function* () {
        // Preparation alone re-enters an interruptible region. `use` inherits the
        // caller's region instead, so a mutation can keep its commit phase
        // uninterruptible on a host that runs it that way.
        const prepared = yield* Effect.interruptible(
          withRepository(yield* remote(context), (repository) =>
            Effect.gen(function* () {
              const version = yield* repository.revision({ commit: revision });
              const boundary = yield* sourceTree(version, context.binding.root);
              return yield* prepareRemote(version, boundary, paths, stage);
            }),
          ),
        );
        return yield* use(prepared);
      }),
    (stage) =>
      fs
        .remove(stage, { recursive: true, force: true })
        .pipe(
          Effect.mapError(
            () => new CleanupFailed({ message: "Prepared Skill staging cleanup failed" }),
          ),
        ),
  );
});

/** Removal eligibility reads only the selected new Roots, never old comparison evidence. */
export const assertRemovedSkills = Effect.fnUntraced(function* (
  context: SourceContext,
  paths: readonly string[],
  revision?: string,
) {
  yield* validateSkillPaths(paths);
  if (!paths.length) return;
  if (context.binding.kind === "local") {
    for (const path of paths)
      if ((yield* inspectLocal(context.binding, path)).status === "present")
        return yield* new ConfigConflict({
          message: "Selected removal is still a valid Skill Root",
        });
    return;
  }
  if (!revision)
    return yield* new InvalidArgument({ message: "Remote removal requires an exact revision" });
  yield* withRepository(yield* remote(context), (repository) =>
    Effect.gen(function* () {
      const version = yield* repository.revision({ commit: revision });
      const boundary = yield* sourceTree(version, context.binding.root);
      for (const path of paths)
        if (yield* skillTree(version, boundary, path))
          return yield* new ConfigConflict({
            message: "Selected removal is still a valid Skill Root",
          });
    }),
  );
});

export const previewSource = Effect.fnUntraced(function* (
  context: SourceContext,
  path: string,
  revision: string,
  installedRoot: string,
  installedRevision: string,
) {
  yield* validateSkillPaths([path]);
  return yield* withRepository(yield* remote(context, sourceCheckBudgetMs), (repository) =>
    Effect.gen(function* () {
      const version = yield* repository.revision({ commit: revision });
      const boundary = yield* sourceTree(version, context.binding.root);
      const old = yield* repository.revision({ commit: installedRevision });
      const oldTree = yield* skillTree(old, yield* sourceTree(old, context.binding.root), path);
      if (!oldTree)
        return yield* new ProviderIntegrityFailed({
          message: "Installed version Root is unavailable",
        });
      const fs = yield* FileSystem;
      const before = new Map<string, { oid: string; executable: boolean; bytes: number }>();
      for (const entry of yield* listFiles(old, oldTree)) {
        if (!["100644", "100755"].includes(entry.mode))
          return yield* new ProviderIntegrityFailed({
            message: "Installed version contains an unsafe entry",
          });
        const file = join(installedRoot, entry.path);
        yield* assertPath(file, "file");
        const stat = yield* fs
          .lstat(file)
          .pipe(
            Effect.mapError(
              () => new ProviderIntegrityFailed({ message: "Installed file is unavailable" }),
            ),
          );
        if (stat.type !== "File")
          return yield* new ProviderIntegrityFailed({ message: "Installed file is unsafe" });
        before.set(entry.path, {
          oid: entry.oid,
          executable: entry.mode === "100755",
          bytes: Number(stat.size),
        });
      }
      return yield* previewFiles(version, boundary, path, installedRoot, before);
    }),
  );
});

/** Config bytes use the same origin objects as Skills, but never Skill discovery rules. */
export const readSourceConfig = Effect.fnUntraced(function* (
  context: SourceContext,
  revision?: string,
) {
  if (context.binding.kind === "local") {
    if (revision)
      return yield* new InvalidArgument({ message: "Local Config Source has no revision" });
    const boundary = yield* localBoundary(context.binding);
    if (!boundary)
      return yield* new SourceNotFound({ message: "Local Config Source is unavailable" });
    const path = join(boundary, "config.jsonc");
    const stat = yield* localStat(path);
    if (!stat) return yield* new ResourceNotFound({ message: "Config Source has no config.jsonc" });
    if (!stat.isFile() || stat.isSymbolicLink())
      return yield* new ProviderIntegrityFailed({ message: "Config is not an ordinary file" });
    const bytes = yield* readLocalFile(path);
    yield* decodeStrictText(bytes);
    return { bytes, version: undefined };
  }
  return yield* withRepository(yield* remote(context), (repository) =>
    Effect.gen(function* () {
      const version = revision
        ? yield* repository.revision({ commit: revision })
        : yield* repository.revision({ current: true });
      if (version.version.refreshError)
        return yield* new ProviderUnavailable({ message: version.version.refreshError });
      const boundary = yield* sourceTree(version, context.binding.root);
      const marker =
        boundary &&
        (yield* version.readTree(boundary)).find((entry) => entry.path === "config.jsonc");
      if (!marker || !["100644", "100755"].includes(marker.mode))
        return yield* new ResourceNotFound({
          message: "Config Source has no ordinary config.jsonc",
        });
      const bytes = yield* requiredBlob(yield* version.blobs([marker.oid], textLimit), marker.oid);
      yield* decodeStrictText(bytes);
      return { bytes, version: version.version };
    }),
  );
});

export { validateSkillPaths } from "./skills";
export type { PreparedSkill } from "./prepare";

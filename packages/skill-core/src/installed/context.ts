import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect, Result } from "effect";
import { assertPath } from "../storage/files";
import { installedCollectionInputs } from "../config/bindings";
import { ConfigConflict } from "../config/errors";
import { TransactionConflict, describeErrno } from "../storage/errors";
import { ProviderIntegrityFailed, ProviderUnavailable } from "../source/errors";
import { State } from "../storage/state";
import type { InstalledMaterialization } from "../storage/schema";
import {
  assertDisclosureSettingsCoherent,
  captureSource,
  migrateLegacyInstalled,
  type SourceCapture,
} from "../workspace/capture";
import type { WorkspaceView } from "../workspace/domain.schema";
import { resolveCollections } from "../collection/graph";
import type { PreparedSkill, SourceContext } from "../source/service";
import { readLocalFile } from "../source/service/local";
import { skillMetadata } from "../source/service/skills";

export const sourceContext = ({ binding, network }: SourceCapture): SourceContext => ({
  binding,
  ...network,
});

/** Every dependent entry is listed: naming only the first would hide blockers the user must clear. */
export const standaloneRemovalConflictMessage = (
  entries: readonly {
    readonly alias: string;
    readonly declared: readonly { readonly file: string }[];
  }[],
) =>
  entries.length === 1
    ? `Installed Skill is used by standalone entry :${entries[0]!.alias} registered in ${entries[0]!.declared
        .map((owner) => owner.file)
        .join(", ")}`
    : `Installed Skill is used by standalone entries ${entries
        .map(
          (entry) =>
            `:${entry.alias} registered in ${entry.declared.map((owner) => owner.file).join(", ")}`,
        )
        .join("; ")}`;

/** One refusal names every dependency kind in force, so clearing the mentioned one never hits a hidden second refusal. */
export const uninstallRemovalConflictMessage = (
  entries: readonly {
    readonly alias: string;
    readonly declared: readonly { readonly file: string }[];
  }[],
  hasMembershipDependencies: boolean,
) => {
  const clauses: string[] = [];
  if (hasMembershipDependencies) clauses.push("Installed Skill has direct Membership dependencies");
  if (entries.length) clauses.push(standaloneRemovalConflictMessage(entries));
  return clauses.join("; ");
};

export const assertStandaloneRemovalClear = Effect.fnUntraced(function* (
  context: InstalledContext,
  source: string,
  removals: readonly string[],
) {
  if (!removals.length) return;
  const workspace = context.workspace;
  yield* assertDisclosureSettingsCoherent(context);
  if (workspace.effective.status !== "complete") return;
  const removed = new Set(removals);
  const dependent = workspace.effective.useEntries.skills.filter(
    (entry) => entry.target.source === source && removed.has(entry.target.path),
  );
  if (dependent.length)
    return yield* new ConfigConflict({ message: standaloneRemovalConflictMessage(dependent) });
});

const ownedInstallations = Effect.fnUntraced(function* ({ state, binding }: SourceCapture) {
  const installed = state.installed.filter((item) => item.source === binding.id);
  for (const item of installed) {
    const identity = item.identityEvidence;
    if (
      item.bindingDigest !== binding.bindingDigest ||
      (item.kind === "local") !== (binding.kind === "local") ||
      (identity.status === "known" &&
        (identity.canonicalOrigin !== binding.origin ||
          identity.originRelativeSkillRoot !==
            [binding.root, item.path].filter(Boolean).join("/"))) ||
      (item.kind === "local" && item.root !== resolve(binding.origin, binding.root, item.path))
    )
      return yield* new ConfigConflict({ message: "Installed Skill owner binding has drifted" });
  }
  return installed.sort((a, b) => a.path.localeCompare(b.path));
});

/** The v6 fingerprint distinguishes an invalid path from a marker lost after validation. */
const localEvidence = Effect.fnUntraced(function* (root: string) {
  yield* assertPath(root, "directory", true).pipe(
    Effect.catchTag(
      "CONFIG_SYMLINK",
      () => new ProviderIntegrityFailed({ message: "Installed Local prefix is unsafe" }),
    ),
  );
  const marker = join(root, "SKILL.md");
  const read = (fallback: boolean) =>
    Effect.tryPromise({
      try: (signal) =>
        readFile(marker, { encoding: "utf8", signal }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || (fallback && error.code === "ENOTDIR")) return undefined;
          throw error;
        }),
      catch: (error) => {
        const reason = describeErrno(error);
        return new ProviderUnavailable({
          message: `Installed Local marker cannot be read: ${marker}${reason ? ` (${reason})` : ""}`,
        });
      },
    });
  const checked = yield* Effect.result(assertPath(marker, "file"));
  if (Result.isSuccess(checked)) {
    const text = yield* read(false);
    if (text !== undefined) return { marker: text };
  }
  return {
    error: Result.isFailure(checked) ? checked.failure._tag : "missing",
    marker: yield* read(true),
  };
});

/** Keep live marker bytes private to the fingerprint and out of installed records. */
export const captureInstalled = Effect.fnUntraced(function* (source: string) {
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const captured = yield* captureSource(source);
      // Consumers needing finality must use the re-captured view inside the publication lock.
      const workspace: WorkspaceView = captured.view;
      const installed = yield* ownedInstallations(captured);
      const evidence = [];
      for (const item of installed)
        evidence.push({
          ...item,
          ...(item.kind === "local" ? { content: yield* localEvidence(item.root) } : {}),
        });
      const baseline = new Bun.CryptoHasher("sha256")
        .update(
          JSON.stringify({
            version: 6,
            environment: state.root,
            source,
            binding: captured.binding.bindingDigest,
            installed: evidence,
          }),
        )
        .digest("hex");
      return { ...captured, installed, baseline, workspace };
    }),
  );
});
export type InstalledContext = Effect.Success<ReturnType<typeof captureInstalled>>;

/** Remote repository entry names stay stable; Local names follow the live marker. */
function preparedMaterializations(
  context: InstalledContext,
  prepared: readonly PreparedSkill[],
): InstalledMaterialization[] {
  return prepared.map((skill) => ({
    source: context.binding.id,
    path: skill.path,
    name: skill.name,
    description: skill.description,
    bindingDigest: context.binding.bindingDigest,
    identityEvidence: {
      status: "known",
      canonicalOrigin: context.binding.origin,
      originRelativeSkillRoot: [context.binding.root, skill.path].filter(Boolean).join("/"),
    },
    ...(skill.kind === "local"
      ? { kind: "local" as const, root: skill.directory }
      : {
          kind: "remote" as const,
          snapshotId: skill.snapshotId,
          adoptedRevision: skill.revision,
          treeIdentity: skill.tree,
          name: context.installed.find((item) => item.path === skill.path)?.name ?? skill.name,
        }),
  }));
}

/** Reacquire the same source under the mutation lock before returning or publishing. */
export const revalidateInstalled = Effect.fnUntraced(function* (expected: InstalledContext) {
  const current = yield* captureInstalled(expected.binding.id).pipe(
    Effect.mapError((error) =>
      error._tag === "SOURCE_NOT_FOUND"
        ? new ConfigConflict({ message: "Source disappeared during the operation" })
        : error,
    ),
  );
  if (current.binding.bindingDigest !== expected.binding.bindingDigest)
    return yield* new ConfigConflict({ message: "Source binding changed during the operation" });
  if (current.baseline !== expected.baseline)
    return yield* new TransactionConflict({
      message: "Installed comparison changed; check again",
    });
  return current;
});

/** Checks current identity ownership and the proposed Collection graph, not just selected names. */
const validateInstallation = Effect.fnUntraced(function* (
  context: InstalledContext,
  additions: readonly InstalledMaterialization[],
  removals: readonly string[] = [],
) {
  const installed = yield* migrateLegacyInstalled(context.state, context.sources);
  const identities = new Set(
    additions.map((item) =>
      item.identityEvidence.status === "known"
        ? `${item.identityEvidence.canonicalOrigin}\0${item.identityEvidence.originRelativeSkillRoot}`
        : undefined,
    ),
  );
  for (const item of installed) {
    const identity = item.identityEvidence;
    if (
      item.source !== context.binding.id &&
      identity.status === "known" &&
      identities.has(`${identity.canonicalOrigin}\0${identity.originRelativeSkillRoot}`)
    )
      return yield* new ConfigConflict({
        message: "Installed Skill identity already belongs to another Source",
      });
  }
  const next = [
    ...installed.filter(
      (item) =>
        !(item.source === context.binding.id && removals.includes(item.path)) &&
        !additions.some((next) => next.source === item.source && next.path === item.path),
    ),
    ...additions,
  ];
  const resolved = yield* resolveCollections(
    context.declarations,
    installedCollectionInputs({ ...context.state, installed: next }, context.sources),
  );
  const previous = context.resolved;
  if ([...resolved.missing].some((address) => !previous.missing.has(address)))
    return yield* new ConfigConflict({
      message: "Remove direct Memberships before removing installed content",
    });
  return next;
});

/** Validate before creating snapshots and again after I/O, using the final graph for the write. */
export const publishInstallation = Effect.fnUntraced(function* (
  expected: InstalledContext,
  prepared: readonly PreparedSkill[],
  removals: readonly string[] = [],
) {
  const state = yield* State;
  yield* state.withLock(
    Effect.gen(function* () {
      const current = yield* revalidateInstalled(expected);
      const additions = preparedMaterializations(current, prepared);
      yield* validateInstallation(current, additions, removals);
      for (const skill of prepared) {
        if (skill.kind === "remote") {
          yield* state.publishSnapshot(skill.snapshotId, skill.directory);
          continue;
        }
        const marker = join(skill.directory, "SKILL.md");
        yield* assertPath(marker, "file");
        const metadata = yield* skillMetadata(yield* readLocalFile(marker));
        if (metadata.name !== skill.name || metadata.description !== skill.description)
          return yield* new TransactionConflict({
            message: "Local content changed during installation",
          });
      }
      const checked = yield* revalidateInstalled(current);
      // The baseline does not cover use entries, so revalidation cannot substitute for this fence.
      yield* assertStandaloneRemovalClear(checked, expected.binding.id, removals);
      const installed = yield* validateInstallation(checked, additions, removals);
      yield* state.write({ installed, configs: checked.state.configs }, current.state.generation);
    }),
  );
});

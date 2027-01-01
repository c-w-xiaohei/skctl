import { Effect } from "effect";
import { ConfigInvalid } from "../config/errors";
import { InvalidArgument } from "../errors";
import type { OperationResult } from "../shared";
import { PinnedCommitUnavailable } from "../source/errors";
import type { SkillAddress } from "../source/schema";
import type { DiscoveredSkillCandidate } from "../source/domain.schema";
import {
  compareSource,
  previewSource,
  withPreparedSkills,
  assertRemovedSkills,
  validateSkillPaths,
  type PreparedSkill,
} from "../source/service";
import { TransactionConflict } from "../storage/errors";
import { State } from "../storage/state";
import {
  assertStandaloneRemovalClear,
  captureInstalled,
  publishInstallation,
  revalidateInstalled,
  sourceContext,
  type InstalledContext,
} from "./context";
import { SkillNotFound } from "./errors";
import type { UpdateObservation, UpdateRequest } from "./domain.schema";

const candidate = ({
  path,
  name,
  description,
}: DiscoveredSkillCandidate): DiscoveredSkillCandidate => ({ path, name, description });

const evidence = (captured: InstalledContext) =>
  captured.installed.map((item) => ({
    ...candidate(item),
    ...(item.kind === "remote"
      ? {
          tree: item.identityEvidence.status === "known" ? item.treeIdentity : undefined,
          revision: item.adoptedRevision,
        }
      : {}),
  }));

const checkUpdateProgram = Effect.fnUntraced(function* (request: {
  readonly source: string;
  readonly observation?: "current" | "retained";
}) {
  const captured = yield* captureInstalled(request.source);
  const result = yield* compareSource(
    sourceContext(captured),
    evidence(captured),
    request.observation === "retained" ? { retained: true } : { current: true },
  );
  // An empty source or offline miss must still pass the final ownership and content guard.
  yield* revalidateInstalled(captured);
  if (!result) return { value: undefined, diagnostics: captured.diagnostics };
  const selected = (paths: readonly string[]) => {
    const matching = new Set(paths);
    return captured.installed
      .filter((item) => matching.has(item.path))
      .map((item) => ({ ...candidate(item), ...result.metadata.get(item.path) }));
  };
  const value: UpdateObservation = {
    source: request.source,
    kind: captured.binding.kind,
    baseline: captured.baseline,
    exactRevision: result.version?.commit,
    observedAt: result.version?.observedAt,
    refreshError: result.version?.refreshError,
    changed: selected(result.changed),
    removed: selected(result.removed),
    unchanged: selected(result.unchanged),
    added: [],
  };
  return { value, diagnostics: captured.diagnostics };
});

type UpdateCheck<A> = Effect.Effect<
  OperationResult<A>,
  Effect.Error<ReturnType<typeof checkUpdateProgram>>,
  Effect.Services<ReturnType<typeof checkUpdateProgram>>
>;

export function checkUpdate(request: {
  readonly source: string;
  readonly observation: "retained";
}): UpdateCheck<UpdateObservation | undefined>;
export function checkUpdate(request: {
  readonly source: string;
  readonly observation?: "current";
}): UpdateCheck<UpdateObservation>;
export function checkUpdate(
  request: Parameters<typeof checkUpdateProgram>[0],
): UpdateCheck<UpdateObservation | undefined> {
  return checkUpdateProgram(request);
}

export const getUpdateBaseline = Effect.fnUntraced(function* (request: {
  readonly source: string;
}) {
  const captured = yield* captureInstalled(request.source);
  return { value: captured.baseline, diagnostics: captured.diagnostics };
});

export const previewUpdate = Effect.fnUntraced(function* (
  request: SkillAddress & { readonly exactRevision?: string; readonly expectedBaseline: string },
) {
  yield* validateSkillPaths([request.path]);
  const state = yield* State;
  const captured = yield* captureInstalled(request.source);
  if (!request.expectedBaseline || request.expectedBaseline !== captured.baseline)
    return yield* new TransactionConflict({
      message: "Installed comparison changed; check updates again",
    });
  const item = captured.installed.find((item) => item.path === request.path);
  if (!item) return yield* new SkillNotFound({ message: "Installed Skill not found" });
  const address = { source: request.source, path: request.path };
  if (item.kind === "local")
    return {
      value: { address, status: "unavailable" as const, reason: "local-live-content" as const },
      diagnostics: captured.diagnostics,
    };
  if (!request.exactRevision)
    return yield* new InvalidArgument({ message: "Remote preview requires an exact revision" });
  const revision = request.exactRevision;
  if (!item.adoptedRevision)
    return yield* new PinnedCommitUnavailable({ message: "Installed version is unresolved" });
  return yield* state.withInstalledRoot(address, (found) =>
    Effect.gen(function* () {
      if (found.item.kind !== "remote" || found.item.snapshotId !== item.snapshotId)
        return yield* new TransactionConflict({
          message: "Installed content changed before preview",
        });
      const result = yield* previewSource(
        sourceContext(captured),
        item.path,
        revision,
        found.root,
        item.adoptedRevision,
      );
      yield* revalidateInstalled(captured);
      return {
        value: {
          address,
          status: "ready" as const,
          installedRevision: item.adoptedRevision,
          targetRevision: revision,
          ...result,
        },
        diagnostics: captured.diagnostics,
      };
    }),
  );
});

export const updateSkills = Effect.fnUntraced(function* (request: UpdateRequest) {
  const selected = [...request.paths, ...(request.remove ?? [])];
  yield* validateSkillPaths(selected);
  if (!selected.length)
    return yield* new InvalidArgument({ message: "Select updates or removals" });
  // Pre-commit reads re-enter interruptible regions so a stop request can
  // still cancel them; the last cancellation point is the interruptible
  // preparation phase before Transactions.publish commits.
  const captured = yield* Effect.interruptible(captureInstalled(request.source));
  if (request.expectedBaseline !== undefined && request.expectedBaseline !== captured.baseline)
    return yield* new TransactionConflict({
      message: "Installed comparison changed; check updates again",
    });
  const installed = new Map(captured.installed.map((item) => [item.path, item]));
  if (selected.some((path) => !installed.has(path)))
    return yield* new SkillNotFound({ message: "Updates require installed Skill Roots" });
  // Fast-path only: the authoritative fence runs inside publishInstallation's final lock hold.
  if (request.remove?.length)
    yield* assertStandaloneRemovalClear(captured, request.source, request.remove);
  const source = sourceContext(captured);
  if (captured.binding.kind !== "local" && !request.exactRevision)
    return yield* new InvalidArgument({ message: "Remote update requires an exact revision" });
  if (captured.binding.kind === "local" && request.exactRevision)
    return yield* new InvalidArgument({ message: "Local Source has no revision" });
  yield* Effect.interruptible(
    assertRemovedSkills(source, request.remove ?? [], request.exactRevision),
  );
  const publish = Effect.fnUntraced(function* (prepared: readonly PreparedSkill[]) {
    for (const skill of prepared) {
      const previous = installed.get(skill.path);
      if (!previous)
        return yield* new SkillNotFound({ message: "Updates require installed Skill Roots" });
      let unchanged =
        previous.kind === "local" &&
        skill.kind === "local" &&
        previous.name === skill.name &&
        previous.description === skill.description;
      if (previous.kind === "remote" && skill.kind === "remote") {
        unchanged = previous.treeIdentity
          ? previous.treeIdentity.objectId === skill.tree.objectId
          : previous.adoptedRevision === skill.revision;
      }
      if (unchanged)
        return yield* new InvalidArgument({ message: "Select only changed Installed Skills" });
    }
    yield* publishInstallation(captured, prepared, request.remove);
  });
  yield* (
    request.paths.length
      ? withPreparedSkills(source, request.paths, request.exactRevision, publish)
      : publish([])
  ).pipe(
    // Map individual failures so a concurrent cleanup failure stays in the cause.
    Effect.mapError((error) => {
      if (error._tag !== "CONFIG_INVALID") return error;
      const rejected = error.diagnostics?.find((item) => item.code === "SOURCE_METADATA_REJECTED");
      if (!rejected) return error;
      const path = request.paths.find(
        (path) => rejected.location?.file === [path, "SKILL.md"].filter(Boolean).join("/"),
      );
      return new ConfigInvalid({
        message: error.message,
        diagnostics: [
          {
            ...rejected,
            code: "UPDATE_NOT_APPLIED",
            message: "Installed content was kept; update metadata was rejected.",
            suggestion: "Fix the target metadata and recheck updates.",
            ...(path !== undefined
              ? {
                  subject: {
                    kind: "installed-skill" as const,
                    address: { source: request.source, path },
                  },
                }
              : {}),
          },
        ],
      });
    }),
  );
  return { value: undefined, diagnostics: captured.diagnostics };
});

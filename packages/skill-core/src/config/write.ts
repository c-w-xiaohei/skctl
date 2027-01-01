import { lstat, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse } from "jsonc-parser";
import { Effect, Schema } from "effect";
import type { ConfigDeclarationOwner, ConfigLevel } from "./schema";
import { InvalidArgument, TextTooLarge } from "../errors";
import { canonicalLocalOrigin } from "../source/identity";
import { parseQualifiedName } from "../collection/names";
import { State } from "../storage/state";
import {
  decodeConfig,
  document,
  edit,
  invalidConfig,
  parseDocument,
  rejectDuplicates,
  validateAgentDocumentFinal,
  validateAgentDocumentText,
  validateDocumentBindings,
  validateDocumentNames,
} from "./document";
import { configSchemaFor, type AgentConfigDocument, type ConfigDocument } from "./schema";
import type { CollectionDeclaration } from "../collection/schema";
import {
  agentConfigFile,
  configFile,
  configInputs,
  resolveProjectRoot,
  type ConfigInput,
} from "./inputs";
import { cachedConfig } from "./bindings";
import { readWorkspaceUnlocked } from "../workspace/capture";
// OWNER: reading batch — seam shape per workspace-api.md §8.
import { resolveEffectiveCollections } from "../collection/resolve";
import { WorkspaceEnv } from "../runtime/environment";
import { ConfigConflict, ConfigInvalid, ConfigSymlink, InvalidUtf8 } from "./errors";
import { describeErrno, ReadFailed } from "../storage/errors";

const strict = { onExcessProperty: "error" } as const;

/**
 * Namespaced source ids contributed by reusable Config Sources are immutable
 * from host edits. Computed from the same coherent inputs as the write itself.
 * A strict-read failure of any contribution (including an adopted cache copy)
 * must propagate: treating it as absent would make immutable ids editable.
 */
const contributionIds: (
  inputs: readonly ConfigInput[],
) => Effect.Effect<
  ReadonlySet<string>,
  InvalidArgument | ConfigInvalid | ConfigSymlink | InvalidUtf8 | TextTooLarge | ReadFailed,
  State
> = Effect.fnUntraced(function* (inputs) {
  const state = yield* State;
  const current = yield* state.read();
  const ids = new Set<string>();
  for (const { file, level } of inputs) {
    const host = yield* document(file, level);
    for (const [configId, binding] of Object.entries(host.configSources ?? {})) {
      const reusable =
        binding.kind === "local"
          ? yield* document(
              join(
                yield* canonicalLocalOrigin(binding.path, dirname(file)),
                binding.root,
                "config.jsonc",
              ),
              "reusable",
            )
          : current.configs[configId]
            ? yield* cachedConfig(configId, current)
            : undefined;
      if (!reusable) continue;
      for (const id of Object.keys(reusable.sources ?? {})) {
        const name = yield* parseQualifiedName(id);
        ids.add(`${configId}/${name}`);
      }
    }
  }
  return ids;
});

export interface ConfigEdit {
  readonly file: string;
  readonly level: ConfigLevel;
  /** Host inputs in scope for this write (global-only when writing global). */
  readonly inputs: readonly ConfigInput[];
  readonly immutableContributions: ReadonlySet<string>;
  document(): ConfigDocument;
  collection(id: string): Effect.Effect<CollectionDeclaration, InvalidArgument>;
  set(path: (string | number)[], value: unknown): void;
  proposed(): ConfigDocument;
  /** Published in the same transaction as the host file; edits preserve unrelated keys and comments byte for byte. */
  readonly auxiliary: {
    readonly file: string;
    document(): AgentConfigDocument;
    set(path: (string | number)[], value: unknown): void;
  };
}

/**
 * Pure ownership comparison, delivered as an Effect so consumers compose it
 * with a plain `yield*` inside their generators.
 */
export function assertDeclarationOwner(
  actual: ConfigDeclarationOwner,
  expected?: ConfigDeclarationOwner,
): Effect.Effect<void, ConfigConflict> {
  return expected &&
    (actual.level !== expected.level ||
      actual.file !== expected.file ||
      actual.pointer !== expected.pointer ||
      actual.namespace !== expected.namespace ||
      !!actual.contribution !== !!expected.contribution)
    ? Effect.fail(new ConfigConflict({ message: "Declaration changed after review" }))
    : Effect.void;
}

// ENOENT at the stat probe is absence. Every other failure is a typed
// unreadable-configuration failure — never silently absent (the write would
// overwrite bytes it could not read) and never a bare defect. The platform
// errno pair explains the failure exactly like the legacy raw propagation did.
const unreadable = (file: string) => (error: unknown) => {
  const reason = describeErrno(error);
  return new ConfigInvalid({
    message: `Configuration cannot be read: ${file}${reason ? ` (${reason})` : ""}`,
  });
};

const lstatTarget = (file: string) =>
  Effect.tryPromise({
    try: () =>
      lstat(file).catch((error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? undefined : Promise.reject(error),
      ),
    catch: unreadable(file),
  });

const readTargetBytes = (file: string) =>
  Effect.tryPromise({
    try: () => readFile(file),
    catch: unreadable(file),
  });

/**
 * `reviewed` carries byte evidence captured during the user's review; the
 * transaction re-reads and compares each captured file, failing with
 * CONFIG_CONFLICT without touching anything on drift.
 */
export function writeConfig<T extends object, E, R>(
  level: ConfigLevel,
  apply: (edit: ConfigEdit) => Effect.Effect<T, E, R>,
  reviewed?: {
    readonly readSet: readonly { readonly path: string; readonly hash: string | null }[];
  },
) {
  return Effect.gen(function* () {
    const env = yield* WorkspaceEnv;
    const state = yield* State;
    return yield* state.withLock(
      Effect.gen(function* () {
        const globalOnly = level === "global" && !env.project;
        const project = globalOnly
          ? { root: resolve(env.cwd), resolution: "global-only" as const }
          : yield* resolveProjectRoot();
        const inputs = configInputs(env, level === "global" ? undefined : project.root);
        const immutableContributions = yield* contributionIds(inputs);
        const file = configFile(env, level, project.root);
        const stat = yield* lstatTarget(file);
        if (stat && (!stat.isFile() || stat.isSymbolicLink()))
          return yield* new ConfigSymlink({
            message: `Configuration file is not an ordinary file: ${file}`,
          });
        const original = stat ? yield* decodeConfig(yield* readTargetBytes(file), file) : "{}\n";
        const host = yield* parseDocument(original, file, level);
        const auxiliaryFile = agentConfigFile(env, level, project.root);
        const auxiliaryStat = yield* lstatTarget(auxiliaryFile);
        if (auxiliaryStat && (!auxiliaryStat.isFile() || auxiliaryStat.isSymbolicLink()))
          return yield* new ConfigSymlink({
            message: `Configuration file is not an ordinary file: ${auxiliaryFile}`,
          });
        const auxiliaryOriginal = auxiliaryStat
          ? yield* decodeConfig(yield* readTargetBytes(auxiliaryFile), auxiliaryFile)
          : "{}\n";
        // Parsing collapses duplicate keys silently.
        yield* rejectDuplicates(auxiliaryOriginal, auxiliaryFile);
        const auxiliaryHost = yield* validateAgentDocumentText(auxiliaryOriginal, auxiliaryFile);
        const directCollection = (
          id: string,
        ): Effect.Effect<CollectionDeclaration, InvalidArgument> =>
          Effect.gen(function* () {
            const collection = host.collections?.[id];
            if (!collection)
              return yield* Effect.fail(
                new InvalidArgument({
                  message: `Collection "${id}" is not directly declared at ${level} scope in ${file}`,
                }),
              );
            return collection;
          });
        let next = original;
        let auxiliaryNext = auxiliaryOriginal;
        const editTarget: ConfigEdit = {
          file,
          level,
          inputs,
          immutableContributions,
          document: () => host,
          collection: directCollection,
          set: (path, value) => {
            next = edit(next, path, value);
          },
          proposed: () => parse(next, [], { allowTrailingComma: true }) as ConfigDocument,
          auxiliary: {
            file: auxiliaryFile,
            document: () => auxiliaryHost,
            set: (path, value) => {
              auxiliaryNext = edit(auxiliaryNext, path, value);
            },
          },
        };
        const result = yield* apply(editTarget);
        const parsed: unknown = parse(next, [], { allowTrailingComma: true });
        let proposed: ConfigDocument | undefined;
        try {
          proposed = Schema.decodeUnknownSync(configSchemaFor(level), strict)(parsed);
        } catch (error) {
          if (!Schema.isSchemaError(error)) throw error;
        }
        if (!proposed) return yield* invalidConfig(file, "Invalid declaration edit");
        yield* validateDocumentNames(proposed, file);
        yield* validateDocumentBindings(proposed, file, false);
        if (auxiliaryNext !== auxiliaryOriginal)
          yield* validateAgentDocumentFinal(auxiliaryNext, auxiliaryFile);
        const workspaceRequest = level === "global" ? { globalOnly: true as const } : {};
        const workspace = yield* readWorkspaceUnlocked(workspaceRequest);
        yield* resolveEffectiveCollections({
          workspace: workspace.view,
          capture: workspace.capture,
          state: yield* state.read(),
          inputs,
          override: { file, value: proposed },
        });
        const auxiliaryChanged = auxiliaryNext !== auxiliaryOriginal;
        const changed = next !== original || auxiliaryChanged;
        let diagnostics = workspace.diagnostics;
        if (changed) {
          // The structured readSet conflict is translated back into the
          // configuration-domain conflict at this boundary.
          const targets = [
            ...(next !== original ? [{ target: file, bytes: next }] : []),
            ...(auxiliaryChanged ? [{ target: auxiliaryFile, bytes: auxiliaryNext }] : []),
          ];
          yield* state.publish(targets, undefined, reviewed?.readSet).pipe(
            Effect.catchTag("TRANSACTION_CONFLICT", (error) =>
              Effect.fail(
                reviewed && error.inputPath !== undefined
                  ? new ConfigConflict({
                      message: `Configuration input changed after review: ${error.inputPath}`,
                    })
                  : error,
              ),
            ),
          );
          // A failed refresh must not turn a committed write into an apparent failure.
          const refreshed = yield* readWorkspaceUnlocked(workspaceRequest).pipe(
            Effect.catch(() => Effect.succeed(undefined)),
          );
          diagnostics = refreshed
            ? refreshed.diagnostics
            : [
                {
                  code: "WORKSPACE_REFRESH_FAILED",
                  severity: "warning",
                  message:
                    "Configuration was saved, but workspace diagnostics could not be refreshed.",
                  location: { file },
                },
              ];
        }
        return {
          value: {
            ...result,
            level,
            file,
            changed,
          },
          diagnostics,
        };
      }),
    );
  });
}

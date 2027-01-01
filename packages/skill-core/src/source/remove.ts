import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Effect } from "effect";
import { ConfigConflict, ConfigInvalid } from "../config/errors";
import { InvalidArgument } from "../errors";
import { SourceNotFound } from "./errors";
import { assertDeclarationOwner } from "../config/write";
import { configFile, resolveProjectRoot } from "../config/inputs";
import { decodeConfig, edit, parseDocument } from "../config/document";
import { assertDisclosureSettingsCoherent, readWorkspaceUnlocked } from "../workspace/capture";
import { readFailed } from "../storage/errors";
import { State } from "../storage/state";
import { WorkspaceEnv } from "../runtime/environment";
import type { SourceRemovalImpact, SourceRemovalRequest } from "./domain.schema";
import type { ConfigDeclarationOwner } from "../config/schema";

const capture = Effect.fnUntraced(function* (request: SourceRemovalRequest) {
  const workspace = yield* readWorkspaceUnlocked();
  // Unreadable settings fail the removal rather than degrade to "no entries".
  yield* assertDisclosureSettingsCoherent(workspace.capture);
  const env = yield* WorkspaceEnv;
  let owner: ConfigDeclarationOwner | undefined;
  if (request.level) {
    const project =
      request.level === "global" && !env.project
        ? { root: resolve(env.cwd) }
        : yield* resolveProjectRoot();
    owner = {
      level: request.level,
      file: configFile(env, request.level, project.root),
      pointer: `/sources/${request.source}`,
    };
  } else {
    if (workspace.view.effective.status !== "complete")
      return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
    const source = workspace.capture.sources.get(request.source);
    if (!source) return yield* new SourceNotFound({ message: "Source not found" });
    if (source.contribution)
      return yield* new InvalidArgument({ message: "Config Source contributions are immutable" });
    if (source.provenance.file)
      owner = {
        ...source.provenance,
        file: source.provenance.file,
        pointer: source.provenance.pointer ?? `/sources/${request.source}`,
        contribution: source.contribution,
      };
  }
  if (!owner) return yield* new SourceNotFound({ message: "Source declaration not found" });
  yield* assertDeclarationOwner(owner, request.expectedOwner);
  const original = yield* decodeConfig(
    yield* Effect.tryPromise({ try: () => readFile(owner.file), catch: readFailed(owner.file) }),
    owner.file,
  );
  if (!(yield* parseDocument(original, owner.file, owner.level)).sources?.[request.source])
    return yield* new SourceNotFound({ message: "Source declaration not found" });
  const state = yield* State;
  const installed = (yield* state.read()).installed
    .filter((item) => item.source === request.source)
    .map(({ source, path }) => ({ source, path }));
  const standalone =
    workspace.view.effective.status === "complete"
      ? workspace.view.effective.useEntries.skills.filter(
          (entry) => entry.target.source === request.source,
        )
      : [];
  const standaloneBlockers = standalone.flatMap((entry) =>
    entry.declared.map((declaringOwner) => ({ reason: "use" as const, owner: declaringOwner })),
  );
  const value: SourceRemovalImpact = {
    kind: "source-removal",
    source: request.source,
    owner,
    installed,
    repairs: installed.map((address) => ({ address, actions: ["rebind", "uninstall"] })),
    blockers: [
      ...installed.map((address) => ({ reason: "installed" as const, address })),
      ...standaloneBlockers,
    ],
    allowed: !installed.length && !standaloneBlockers.length,
  };
  return { value, original, owner, standalone, diagnostics: workspace.diagnostics };
});

export const previewSourceRemoval = Effect.fnUntraced(function* (request: SourceRemovalRequest) {
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const result = yield* capture(request);
      return { value: result.value, diagnostics: result.diagnostics };
    }),
  );
});

export const removeSource = Effect.fnUntraced(function* (request: SourceRemovalRequest) {
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const result = yield* capture(request);
      if (!result.value.allowed) {
        const dependencies = result.standalone.length
          ? `; standalone entries depending on it: ${result.standalone
              .map(
                (entry) =>
                  `:${entry.alias} registered in ${entry.declared
                    .map((owner) => owner.file)
                    .join(", ")}`,
              )
              .join("; ")}`
          : "";
        return yield* new ConfigConflict({
          message: `Source has installed content or belongs to a Config Source${dependencies}`,
        });
      }
      const next = edit(result.original, ["sources", request.source], undefined);
      yield* parseDocument(next, result.owner.file, result.owner.level);
      yield* state.publish([{ target: result.owner.file, bytes: next }]);
      return { value: undefined, diagnostics: result.diagnostics };
    }),
  );
});

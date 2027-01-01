import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { InvalidArgument } from "../../errors";
import { readSourceConfig } from "../../source/service";
import { State } from "../../storage/state";
import {
  captureConfigSource,
  migrateLegacyInstalled,
  readWorkspaceUnlocked,
  type ConfigSourceCapture,
} from "../../workspace/capture";
import { sourceView } from "../bindings";
import { readFailed } from "../../storage/errors";
import { decodeConfig, edit, parseDocument, validateConfigBytes } from "../document";
import { assertDeclarationOwner } from "../write";
import { contributions, configImpact } from "./impact";
import type { ConfigLevel } from "../schema";
import type { AdoptConfigRequest, ConfigSourceImpact } from "../domain.schema";
import type { ReusableConfigDocument } from "../schema";
import { ConfigConflict } from "../errors";
// OWNER: source batch — source/errors.ts.
import { SourceNotFound } from "../../source/errors";

type Capture = ConfigSourceCapture;

/**
 * Rebuilds the canonical binding the declaration currently implies. The
 * declaration view only carries the raw binding, so the digest-bearing form
 * is derived at the remote boundary exactly like the legacy context helper.
 */
const declaredBinding = (captured: Capture) =>
  sourceView(
    captured.source.id,
    captured.source.binding,
    captured.source.owner.file,
    captured.source.owner.level,
  );

/**
 * The declaration fingerprint: host owner identity plus the canonical binding
 * digest. Composes as an Effect because canonicalization validates.
 */
const fingerprint = (capture: Capture) =>
  Effect.map(declaredBinding(capture), (view) =>
    JSON.stringify([capture.source.owner, view.bindingDigest]),
  );

/**
 * Locked recapture of the same Config Source. A vanished declaration is a
 * conflict of the operation in flight, not a lookup failure; any other
 * capture failure propagates untouched.
 */
const revalidate = Effect.fnUntraced(function* (captured: Capture) {
  const current = yield* captureConfigSource(captured.source.id).pipe(
    Effect.catchTag("SOURCE_NOT_FOUND", () =>
      Effect.fail(
        new ConfigConflict({ message: "Config Source disappeared during the operation" }),
      ),
    ),
  );
  const [before, after] = yield* Effect.all([fingerprint(captured), fingerprint(current)]);
  if (after !== before)
    return yield* new ConfigConflict({ message: "Config Source changed during the operation" });
  return current;
});

/**
 * Bytes the operation compares against: live content for a local binding,
 * the adopted cache copy otherwise. Cache reads are integrity evidence —
 * unexpected filesystem failures stay defects exactly like the legacy raw
 * read.
 */
const currentConfig = Effect.fnUntraced(function* (captured: Capture) {
  const { source, state } = captured;
  if (source.binding.kind === "local") {
    const result = yield* readSourceConfig({
      binding: yield* declaredBinding(captured),
      proxy: captured.network.proxy,
    });
    return yield* validateConfigBytes(result.bytes);
  }
  const applied = state.configs[source.id];
  if (!applied) return undefined;
  const { root } = yield* State;
  const cacheFile = join(root, "configs", applied.digest, "config.jsonc");
  const bytes = yield* Effect.tryPromise({
    try: () => readFile(cacheFile),
    catch: readFailed(cacheFile),
  });
  return yield* validateConfigBytes(bytes);
});

const validateObservation = (
  request: AdoptConfigRequest,
  captured: Capture,
  value: ReusableConfigDocument,
) =>
  Effect.gen(function* () {
    const observation = request.observation;
    if (!observation) return;
    const expected = yield* contributions(captured.source, value, request.exactRevision);
    if (
      observation.id !== request.id ||
      observation.exactRevision !== request.exactRevision ||
      JSON.stringify(observation.contributions) !== JSON.stringify(expected)
    )
      return yield* new ConfigConflict({
        message: "Config observation does not match the exact target",
      });
  });

const inspect = (
  captured: Capture,
  kind: ConfigSourceImpact["kind"],
  proposed?: ReusableConfigDocument,
  revision?: string,
) =>
  Effect.gen(function* () {
    const impact = yield* configImpact(
      captured.workspace,
      captured.source,
      kind,
      yield* currentConfig(captured),
      proposed,
      revision,
    );
    if (!proposed || !revision) return impact;
    // The adoption simulation captures the workspace with the proposed bytes
    // pinned at the exact revision. Business failures only mean the adoption
    // cannot be proven safe — they degrade to an incomplete blocker exactly
    // like the legacy containment, never aborting the preview. A typed read
    // failure is real evidence about user files and propagates instead;
    // defects and interruptions are never caught either way.
    const simulated = yield* readWorkspaceUnlocked({
      remoteConfigOverride: { id: captured.source.id, commit: revision, value: proposed },
    }).pipe(
      Effect.catchIf(
        (error) => error._tag !== "READ_FAILED",
        () => Effect.succeed(undefined),
      ),
    );
    if (simulated && simulated.view.effective.status === "complete") return impact;
    return {
      ...impact,
      blockers: [...impact.blockers, { reason: "incomplete" as const }],
      allowed: false,
    };
  });

export const observeConfigSource = Effect.fnUntraced(function* (request: { readonly id: string }) {
  const captured = yield* captureConfigSource(request.id);
  if (captured.source.binding.kind === "local")
    return yield* new InvalidArgument({ message: "Local Config Source has no revision" });
  const result = yield* readSourceConfig({
    binding: yield* declaredBinding(captured),
    proxy: captured.network.proxy,
  });
  const config = yield* validateConfigBytes(result.bytes);
  yield* revalidate(captured);
  return {
    value: {
      id: request.id,
      kind: captured.source.binding.kind,
      exactRevision: result.version!.commit,
      contributions: yield* contributions(captured.source, config, result.version!.commit),
    },
    diagnostics: captured.diagnostics,
  };
});

export const previewConfigAdoption = Effect.fnUntraced(function* (request: AdoptConfigRequest) {
  const captured = yield* captureConfigSource(request.id);
  if (captured.source.binding.kind === "local" || !request.exactRevision)
    return yield* new InvalidArgument({ message: "Adoption requires an exact remote revision" });
  const result = yield* readSourceConfig(
    { binding: yield* declaredBinding(captured), proxy: captured.network.proxy },
    request.exactRevision,
  );
  const config = yield* validateConfigBytes(result.bytes);
  yield* validateObservation(request, captured, config);
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const current = yield* revalidate(captured);
      return {
        value: yield* inspect(current, "config-source-adopt", config, request.exactRevision),
        diagnostics: current.diagnostics,
      };
    }),
  );
});

export const adoptConfigSource = Effect.fnUntraced(function* (request: AdoptConfigRequest) {
  const captured = yield* captureConfigSource(request.id);
  if (captured.source.binding.kind === "local" || !request.exactRevision)
    return yield* new InvalidArgument({ message: "Adoption requires an exact remote revision" });
  // Acquisition is pre-commit I/O: it re-enters an interruptible region so a
  // stop request lands here instead of after the network round trip, exactly
  // like the prepared-skill regions of the other mutations.
  const result = yield* Effect.interruptible(
    readSourceConfig(
      { binding: yield* declaredBinding(captured), proxy: captured.network.proxy },
      request.exactRevision,
    ),
  );
  const config = yield* validateConfigBytes(result.bytes);
  yield* validateObservation(request, captured, config);
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const current = yield* revalidate(captured);
      const impact = yield* inspect(current, "config-source-adopt", config, request.exactRevision);
      if (!impact.allowed)
        return yield* new ConfigConflict({
          message: "Config adoption changes installed owners or graph dependencies",
        });
      const installed = yield* migrateLegacyInstalled(current.state);
      const digest = yield* state.publishConfig(result.bytes);
      yield* state.write(
        {
          installed,
          configs: {
            ...current.state.configs,
            [request.id]: { commit: request.exactRevision, digest },
          },
        },
        current.state.generation,
      );
      return { value: undefined, diagnostics: current.diagnostics };
    }),
  );
});

const previewRemoval = (id: string, kind: "config-source-forget" | "config-source-removal") =>
  Effect.gen(function* () {
    const state = yield* State;
    return yield* state.withLock(
      Effect.gen(function* () {
        const captured = yield* captureConfigSource(id);
        return {
          value: yield* inspect(captured, kind),
          diagnostics: captured.diagnostics,
        };
      }),
    );
  });

export const previewConfigForget = (request: { readonly id: string }) =>
  previewRemoval(request.id, "config-source-forget");

export const previewConfigRemoval = (request: { readonly id: string }) =>
  previewRemoval(request.id, "config-source-removal");

export const forgetConfig = (request: { readonly id: string }) =>
  Effect.gen(function* () {
    const state = yield* State;
    return yield* state.withLock(
      Effect.gen(function* () {
        const captured = yield* captureConfigSource(request.id);
        if (!captured.state.configs[request.id])
          return yield* new SourceNotFound({ message: "Config Source is not adopted" });
        const impact = yield* inspect(captured, "config-source-forget");
        if (!impact.allowed)
          return yield* new ConfigConflict({
            message: "Config Source has installed content or graph dependencies",
          });
        const installed = yield* migrateLegacyInstalled(captured.state);
        yield* state.write(
          {
            installed,
            configs: Object.fromEntries(
              Object.entries(captured.state.configs).filter(([id]) => id !== request.id),
            ),
          },
          captured.state.generation,
        );
        return { value: undefined, diagnostics: captured.diagnostics };
      }),
    );
  });

export const removeConfig = (request: { readonly id: string; readonly level?: ConfigLevel }) =>
  Effect.gen(function* () {
    const state = yield* State;
    return yield* state.withLock(
      Effect.gen(function* () {
        const captured = yield* captureConfigSource(request.id);
        const { owner } = captured.source;
        if (request.level) yield* assertDeclarationOwner(owner, { ...owner, level: request.level });
        const impact = yield* inspect(captured, "config-source-removal");
        if (!impact.allowed)
          return yield* new ConfigConflict({
            message: "Config Source has installed content or graph dependencies",
          });
        // The declaration bytes are integrity evidence: read failures are
        // typed with the errno pair instead of degrading into absence.
        const originalBytes = yield* Effect.tryPromise({
          try: () => readFile(owner.file),
          catch: readFailed(owner.file),
        });
        const original = yield* decodeConfig(originalBytes, owner.file);
        const ownerDocument = yield* parseDocument(original, owner.file, owner.level);
        const declaration = ownerDocument.configSources?.[request.id];
        const [declarationDigest, capturedDigest] = yield* Effect.all([
          declaration
            ? Effect.map(
                sourceView(request.id, declaration, owner.file, owner.level),
                (view) => view.bindingDigest,
              )
            : Effect.succeed(undefined),
          Effect.map(
            sourceView(request.id, captured.source.binding, owner.file, owner.level),
            (view) => view.bindingDigest,
          ),
        ]);
        if (!declaration || declarationDigest !== capturedDigest)
          return yield* new ConfigConflict({ message: "Config Source changed during removal" });
        const next = edit(original, ["configSources", request.id], undefined);
        yield* parseDocument(next, owner.file, owner.level);
        const installed = yield* migrateLegacyInstalled(captured.state);
        const nextState = {
          version: 4 as const,
          generation: captured.state.generation + 1,
          installed,
          configs: Object.fromEntries(
            Object.entries(captured.state.configs).filter(([id]) => id !== request.id),
          ),
        };
        yield* state.publish(
          [
            { target: owner.file, bytes: next },
            { target: join(state.root, "state.json"), bytes: `${JSON.stringify(nextState)}\n` },
          ],
          captured.state.generation,
        );
        return { value: undefined, diagnostics: captured.diagnostics };
      }),
    );
  });

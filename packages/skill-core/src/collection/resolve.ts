import { dirname, join } from "node:path";
import { Effect, Schema } from "effect";
import type { WorkspaceView } from "../workspace/domain.schema";
import { resolveCollections, type CollectionContribution } from "./graph";
// OWNER: management batch — collection/names.ts, collection/graph.ts,
// collection/errors.ts, installed/errors.ts. All pure validators there return
// lazy Effects, so they are yielded directly; `lift` does not exist.
import { parseQualifiedName } from "./names";
import { SkillNotFound } from "../installed/errors";
// OWNER: source batch — source/identity.ts validation helpers are lazy Effects.
import { canonicalLocalOrigin } from "../source/identity";
import type { StateContents } from "../storage/schema";
import { document, invalidConfig } from "../config/document";
import { configSchemaFor, type ConfigDocument, type ConfigLevel } from "../config/schema";
import { InvalidArgument } from "../errors";
import { ConfigConflict, ConfigInvalid } from "../config/errors";
import { cachedConfig, contributedCollection, installedCollectionInputs } from "../config/bindings";
import { readWorkspaceUnlocked, type WorkspaceCapture } from "../workspace/capture";

const strict = { onExcessProperty: "error" } as const;

/**
 * Selector resolution for the read operations. The caller runs this inside the
 * mutation-lock acquisition that registers the snapshot use (see the state
 * batch's `withInstalledRoot` callback form), so `readWorkspaceUnlocked` is the
 * correct capture entry — exactly like the legacy coordinator flow. Messages
 * and branch order are the legacy ones, byte for byte.
 */
export const resolveInstalledSelector = Effect.fnUntraced(function* (selector: string) {
  const parts = selector.split(":");
  const alias = parts.length === 2 && parts[0] === "" ? parts[1]! : undefined;
  const [collection, name, extra] = parts;
  if (!alias && (!collection || !name || extra))
    return yield* new InvalidArgument({ message: "Invalid Skill Selector" });
  const workspace = yield* readWorkspaceUnlocked();
  const effective = workspace.view.effective;
  if (effective.status !== "complete")
    return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
  if (effective.agent.status !== "available")
    return yield* new ConfigInvalid({
      message: effective.agent.reasons[0]?.message ?? "Catalog unavailable",
    });
  const capture = workspace.capture;
  const state = capture.state;
  const resolved = capture.resolved;
  // Missing targets and unregistered aliases are indistinguishable absence — never substituted by name guessing.
  if (alias) {
    const entry = effective.useEntries.skills.find((item) => item.alias === alias);
    if (!entry)
      return yield* new SkillNotFound({ message: `Skill Selector is not exposed: ${selector}` });
    const item = state.installed.find(
      (candidate) =>
        candidate.source === entry.target.source && candidate.path === entry.target.path,
    );
    if (!item)
      return yield* new SkillNotFound({ message: `Installed Skill not found: ${selector}` });
    const owner = capture.sources.get(item.source);
    if (!owner || owner.bindingDigest !== item.bindingDigest)
      return yield* new ConfigConflict({ message: "Installed Skill owner is not healthy" });
    return { address: entry.target, item, declaration: owner.provenance };
  }
  const reachable = new Set<string>();
  const pending = [...effective.use];
  while (pending.length) {
    const id = pending.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const reference of Object.values(resolved.references.get(id) ?? {}))
      pending.push(reference.collection);
  }
  if (!reachable.has(collection))
    return yield* new SkillNotFound({ message: `Skill Selector is not exposed: ${selector}` });
  const address = resolved.members.get(collection)?.get(name);
  if (!address)
    return yield* new SkillNotFound({ message: `Installed Skill not found: ${selector}` });
  const item = state.installed.find(
    (candidate) => candidate.source === address.source && candidate.path === address.path,
  );
  if (!item) return yield* new SkillNotFound({ message: `Installed Skill not found: ${selector}` });
  const owner = capture.sources.get(item.source);
  if (!owner || owner.bindingDigest !== item.bindingDigest)
    return yield* new ConfigConflict({ message: "Installed Skill owner is not healthy" });
  return { address, item, declaration: owner.provenance };
});

/**
 * Effective graph resolution over the capture's inputs. The override follows
 * the legacy byte discipline: strict decoding consumes the decoded output so
 * declaration order stays canonical, and any excess key or invalid value is
 * the document-invalid failure at the override's own file. Remote reusable
 * reads go through the workspace batch's `cachedConfig` single-read seam.
 */
export const resolveEffectiveCollections = Effect.fnUntraced(function* (input: {
  readonly workspace: WorkspaceView;
  readonly capture: WorkspaceCapture;
  readonly state: StateContents;
  readonly inputs: readonly { readonly level: ConfigLevel; readonly file: string }[];
  readonly override?:
    | { readonly file: string; readonly value: ConfigDocument }
    | readonly { readonly file: string; readonly value: ConfigDocument }[];
}) {
  const declarations: CollectionContribution[] = [];
  for (const { level, file } of input.inputs) {
    let host: ConfigDocument;
    const replacement = Array.isArray(input.override)
      ? input.override.find((item) => item.file === file)
      : input.override;
    if (replacement?.file === file) {
      // Overrides reuse the decoded output so declaration order stays canonical.
      host = yield* Schema.decodeUnknownEffect(
        configSchemaFor(level),
        strict,
      )(replacement.value).pipe(
        Effect.mapError(() => invalidConfig(file, "Invalid declaration override")),
      );
    } else {
      host = yield* document(file, level);
    }
    for (const [id, declaration] of Object.entries(host.collections ?? {})) {
      declarations.push({
        id,
        declaration,
        owner: { level, file, pointer: `/collections/${id}` },
      });
    }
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
          : input.state.configs[configId]
            ? yield* cachedConfig(configId, input.state)
            : undefined;
      if (!reusable) continue;
      for (const [id, value] of Object.entries(reusable.collections ?? {})) {
        const namespaced = `${configId}/${yield* parseQualifiedName(id)}`;
        declarations.push({
          id: namespaced,
          declaration: yield* contributedCollection(configId, value),
          owner: { level, file, pointer: `/configSources/${configId}/collections/${id}` },
        });
      }
    }
  }
  if (input.workspace.effective.status !== "complete")
    return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
  return yield* resolveCollections(
    declarations,
    installedCollectionInputs(input.state, input.capture.sources),
  );
});

import { Effect } from "effect";
import type { ConfigLevel } from "../config/schema";
import type {
  AddSkillUseRequest,
  RemoveSkillUseRequest,
  SetUseRequest,
  UseCollectionRequest,
} from "./domain.schema";
import { ConfigConflict, ConfigInvalid } from "../config/errors";
import { InvalidArgument } from "../errors";
import { resolveCollectionUse } from "./graph";
import { writeConfig, type ConfigEdit } from "../config/write";
import { pointerSegment } from "../config/document";
import { readWorkspaceUnlocked } from "../workspace/capture";
import { resolveEffectiveCollections } from "./resolve";
import { captureCollectionUse, collectionUseImpact } from "./preview";
import { sameReview } from "../config/identity";
import { State } from "../storage/state";

/** Only an own key is a registration: an ordinary lookup would misread Object.prototype members as existing content. */
const ownEntry = <T>(object: Record<string, T> | undefined, key: string): T | undefined =>
  object !== undefined && Object.hasOwn(object, key) ? object[key] : undefined;

/**
 * Revoking a declaration revokes its settings in the same write, so
 * re-adding a Collection later is a fresh registration whose old settings
 * never revive.
 */
const editUse = (
  level: ConfigLevel,
  transform: (before: readonly string[]) => readonly string[],
  afterEdit?: (edit: ConfigEdit) => void,
  reviewed?: {
    readonly readSet: readonly { readonly path: string; readonly hash: string | null }[];
  },
) =>
  writeConfig(
    level,
    (edit: ConfigEdit) =>
      Effect.gen(function* () {
        const before = [...(edit.document().use ?? [])];
        const after = [...transform(before)];
        if (new Set(after).size !== after.length)
          return yield* new InvalidArgument({
            message: "Collection Use cannot contain duplicate Collection IDs",
          });
        const workspace = yield* readWorkspaceUnlocked();
        const effective = workspace.view.effective;
        if (effective.status !== "complete")
          return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
        if (
          after.some((id) => !effective.collectionsView.some((collection) => collection.id === id))
        )
          return yield* new ConfigConflict({ message: "Collection Use is incomplete" });
        edit.set(["use"], after);
        for (const collection of before)
          if (
            !after.includes(collection) &&
            ownEntry(edit.auxiliary.document().collections, collection)
          )
            edit.auxiliary.set(["collections", collection], undefined);
        afterEdit?.(edit);
        const state = yield* State;
        const resolved = yield* resolveEffectiveCollections({
          workspace: workspace.view,
          capture: workspace.capture,
          state: yield* state.read(),
          inputs: edit.inputs,
          override: { file: edit.file, value: edit.proposed() },
        });
        if (after.length && !resolveCollectionUse(resolved, after).complete)
          return yield* new ConfigConflict({ message: "Collection Use is incomplete" });
        return { use: { before, after } };
      }),
    reviewed,
  );

/** A stale reviewed impact is refused: the write never overwrites bytes the reviewer did not see. */
export const setUse = Effect.fnUntraced(function* (request: SetUseRequest) {
  if (!request.reviewedImpact) return yield* editUse(request.level, () => request.collections);
  const state = yield* State;
  return yield* state.withLock(
    Effect.gen(function* () {
      const { workspace, evidence } = yield* captureCollectionUse();
      const current = yield* collectionUseImpact(
        { level: request.level, collections: request.collections },
        workspace.view,
        evidence,
      );
      if (!sameReview(request.reviewedImpact, current))
        return yield* new ConfigConflict({ message: "Collection Use impact changed after review" });
      return yield* editUse(request.level, () => request.collections, undefined, {
        readSet: evidence.readSet,
      });
    }),
  );
});

/** Only explicitly given fields are recorded; omitted fields and unrelated keys keep their bytes exactly. */
export const addUse = Effect.fnUntraced(function* (request: UseCollectionRequest) {
  return yield* editUse(
    request.level,
    (before) => (before.includes(request.collection) ? before : [...before, request.collection]),
    (edit) => {
      if (request.disclose !== undefined)
        edit.auxiliary.set(["collections", request.collection, "disclose"], request.disclose);
      if (request.description !== undefined)
        edit.auxiliary.set(["collections", request.collection, "description"], request.description);
    },
  );
});

/** Orphaned settings whose declaration was already absent are not part of the before→after transition: only an explicit removal collects them. */
export const removeUse = Effect.fnUntraced(function* (request: UseCollectionRequest) {
  return yield* editUse(
    request.level,
    (before) => before.filter((collection) => collection !== request.collection),
    (edit) => {
      if (ownEntry(edit.auxiliary.document().collections, request.collection))
        edit.auxiliary.set(["collections", request.collection], undefined);
    },
  );
});

/** The exact installed address and owning binding digest must match — a missing or differently-owned installation is rejected, never guessed by name. */
export const addSkillUse = Effect.fnUntraced(function* (request: AddSkillUseRequest) {
  return yield* writeConfig(request.level, (edit) =>
    Effect.gen(function* () {
      const workspace = yield* readWorkspaceUnlocked();
      const state = yield* State;
      const installed = (yield* state.read()).installed.find(
        (item) => item.source === request.address.source && item.path === request.address.path,
      );
      const owner = installed ? workspace.capture.sources.get(installed.source) : undefined;
      if (!installed || !owner || owner.bindingDigest !== installed.bindingDigest)
        return yield* new ConfigConflict({
          message: `Installed Skill is not available: ${request.address.source}/${request.address.path}`,
        });
      const alias = request.alias ?? installed.name;
      // "__proto__" can never be an own key of the settings object — assigning
      // it mutates the prototype. Rejected before any edit is staged, so zero writes.
      if (alias === "__proto__")
        return yield* new InvalidArgument({
          message: `The alias "__proto__" cannot be registered: it cannot exist as an own key of the settings object`,
        });
      const existing = ownEntry(edit.auxiliary.document().skills, alias);
      if (
        existing &&
        (existing.source !== request.address.source || existing.path !== request.address.path)
      )
        return yield* new ConfigConflict({
          message: `Skill alias "${alias}" already targets ${existing.source}/${existing.path} in ${edit.auxiliary.file}`,
        });
      // Cross-scope conflict is decided from the raw per-scope registrations,
      // never from the projected entries, which drop shadowed registrations
      // the write must still see.
      {
        const conflicts: {
          readonly file: string;
          readonly source: string;
          readonly path: string;
        }[] = [];
        for (const agent of workspace.capture.agents) {
          if (agent.file === edit.auxiliary.file) continue;
          const registration = ownEntry(agent.value.skills, alias);
          if (
            registration &&
            (registration.source !== request.address.source ||
              registration.path !== request.address.path)
          )
            conflicts.push({
              file: agent.file,
              source: registration.source,
              path: registration.path,
            });
        }
        if (conflicts.length)
          return yield* new ConfigConflict({
            message: `Skill alias "${alias}" already targets ${conflicts
              .map((conflict) => `${conflict.source}/${conflict.path} in ${conflict.file}`)
              .join(
                ", ",
              )}; refusing to overwrite it with ${request.address.source}/${request.address.path} in ${edit.auxiliary.file}`,
            diagnostics: [
              {
                code: "CONFIG_CONFLICT",
                severity: "warning",
                message: `Skill alias "${alias}" is already registered for a different target; the conflicting write in ${edit.auxiliary.file} is refused`,
                location: {
                  file: edit.auxiliary.file,
                  pointer: `/skills/${pointerSegment(alias)}`,
                },
                related: conflicts.map((conflict) => ({
                  message: `Existing registration of "${alias}" targets ${conflict.source}/${conflict.path}`,
                  file: conflict.file,
                  pointer: `/skills/${pointerSegment(alias)}`,
                })),
              },
            ],
          });
      }
      if (!existing)
        edit.auxiliary.set(["skills", alias], {
          source: request.address.source,
          path: request.address.path,
        });
      if (request.disclose !== undefined)
        edit.auxiliary.set(["skills", alias, "disclose"], request.disclose);
      if (request.description !== undefined)
        edit.auxiliary.set(["skills", alias, "description"], request.description);
      return { alias, target: request.address };
    }),
  );
});

/** Whether the key existed is part of the result: removing a never-registered alias is a no-op, not a deletion. */
export const removeSkillUse = Effect.fnUntraced(function* (request: RemoveSkillUseRequest) {
  return yield* writeConfig(request.level, (edit) =>
    Effect.sync(() => {
      const existed = ownEntry(edit.auxiliary.document().skills, request.alias) !== undefined;
      if (existed) edit.auxiliary.set(["skills", request.alias], undefined);
      return { alias: request.alias, existed };
    }),
  );
});

import { Effect, Schema } from "effect";
import {
  createCollectionRequestSchema,
  setCollectionContentRequestSchema,
  type AddMemberRequest,
  type AddReferenceRequest,
  type CollectionRequest,
  type CreateCollectionRequest,
  type ImportMembersRequest,
  type RemoveMemberRequest,
  type RemoveReferenceRequest,
  type ReviewedMemberEditRequest,
  type SetLinkRequest,
  type SetCollectionContentRequest,
} from "./domain.schema";
import { ConfigConflict, ConfigInvalid } from "../config/errors";
import { InvalidArgument } from "../errors";
import { ReferenceNotFound, ExposureConflict } from "./errors";
import { sameSkillAddress } from "./graph";
import { parseNameSegment, parseQualifiedName } from "./names";
import { assertDeclarationOwner, writeConfig, type ConfigEdit } from "../config/write";
import { changedLinks, membershipBatchAffected, sameMembershipAffected } from "./impact";
import { readWorkspaceUnlocked } from "../workspace/capture";
import { resolveEffectiveCollections } from "./resolve";
import {
  normalizeMemberEdit,
  editMembers as transformMembers,
  importMembers as importDelta,
} from "./members";
import { State } from "../storage/state";

// Request inputs mirror the old loose object extraction: unknown keys are
// stripped from the output, so only declared fields reach the document edit.
// The Exit shape keeps validation failures in data without a throw boundary.
const decodeRequest = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  input: unknown,
): S["Type"] | undefined => {
  if (!Schema.is(schema)(input)) return undefined;
  const decoded = Schema.decodeUnknownExit(schema)(input);
  return decoded._tag === "Success" ? decoded.value : undefined;
};

const collection = Effect.fnUntraced(function* (
  edit: ConfigEdit,
  request: CollectionRequest,
  memberName?: string,
) {
  yield* parseQualifiedName(request.collection);
  const declaration = yield* edit.collection(request.collection);
  const pointer =
    memberName !== undefined &&
    request.expectedOwner?.pointer === `/collections/${request.collection}/members/${memberName}`
      ? `/collections/${request.collection}/members/${memberName}`
      : `/collections/${request.collection}`;
  yield* assertDeclarationOwner(
    { level: edit.level, file: edit.file, pointer },
    request.expectedOwner,
  );
  return declaration;
});

export const createCollection = Effect.fnUntraced(function* (request: CreateCollectionRequest) {
  const parsed = decodeRequest(createCollectionRequestSchema, request);
  if (!parsed)
    return yield* new InvalidArgument({ message: "Invalid Collection creation request" });
  const { level, collection, ...content } = parsed;
  return yield* writeConfig(level, (edit) =>
    Effect.gen(function* () {
      yield* parseQualifiedName(collection);
      if (edit.document().collections?.[collection])
        return yield* new ConfigConflict({ message: "Collection already exists" });
      edit.set(["collections", collection], content);
      return {};
    }),
  );
});

export const setCollectionContent = Effect.fnUntraced(function* (
  request: SetCollectionContentRequest,
) {
  const content = decodeRequest(setCollectionContentRequestSchema, request);
  if (!content) return yield* new InvalidArgument({ message: "Invalid Collection content" });
  if (content.description === undefined && content.instructions === undefined)
    return yield* new InvalidArgument({ message: "Specify a description or instructions change" });
  return yield* writeConfig(content.level, (edit) =>
    Effect.gen(function* () {
      yield* collection(edit, content);
      for (const field of ["description", "instructions"] as const) {
        if (content[field] !== undefined)
          edit.set(["collections", content.collection, field], content[field] ?? undefined);
      }
      return {};
    }),
  );
});

export const removeCollection = Effect.fnUntraced(function* (request: CollectionRequest) {
  return yield* writeConfig(request.level, (edit) =>
    Effect.gen(function* () {
      const declaration = yield* collection(edit, request);
      const workspace = yield* readWorkspaceUnlocked();
      if (workspace.view.effective.status !== "complete")
        return yield* new ConfigInvalid({ message: "Configuration is incomplete" });
      const dependent =
        (declaration.links?.length ?? 0) > 0 ||
        workspace.view.configs.some((config) =>
          config.direct.collectionUse.some((use) => use.collection === request.collection),
        ) ||
        workspace.view.effective.collectionsView.some(
          (item) =>
            item.references.some((reference) => reference.collection === request.collection) ||
            item.links.some((link) => link.collection === request.collection),
        );
      if (
        dependent ||
        !workspace.view.effective.collectionsView.some((item) => item.id === request.collection)
      )
        return yield* new ConfigConflict({ message: "Collection has declaration dependencies" });
      edit.set(["collections", request.collection], undefined);
      return {};
    }),
  );
});

export const addMember = Effect.fnUntraced(function* (request: AddMemberRequest) {
  return yield* writeConfig(request.level, (edit) =>
    Effect.gen(function* () {
      yield* parseNameSegment(request.name);
      const current = (yield* collection(edit, request)).members?.[request.name];
      if (current && !sameSkillAddress(current, request.address))
        return yield* new ConfigConflict({ message: "Membership entry name is already in use" });
      edit.set(["collections", request.collection, "members", request.name], request.address);
      return {};
    }),
  );
});

export const removeMember = Effect.fnUntraced(function* (request: RemoveMemberRequest) {
  return yield* writeConfig(request.level, (edit) =>
    Effect.gen(function* () {
      yield* parseNameSegment(request.name);
      const member = (yield* collection(edit, request, request.name)).members?.[request.name];
      if (!member)
        return yield* new InvalidArgument({
          message: `Membership "${request.name}" is not directly declared in Collection "${request.collection}" at ${request.level} scope in ${edit.file}`,
        });
      if (request.expectedAddress && !sameSkillAddress(member, request.expectedAddress))
        return yield* new ConfigConflict({ message: "Membership changed after preview" });
      edit.set(["collections", request.collection, "members", request.name], undefined);
      return {};
    }),
  );
});

export const editMembers = Effect.fnUntraced(function* (request: ReviewedMemberEditRequest) {
  const normalized = yield* normalizeMemberEdit(request);
  return yield* writeConfig(request.level, (edit) =>
    Effect.gen(function* () {
      const { members, changed } = yield* transformMembers(
        (yield* collection(edit, request)).members ?? {},
        normalized,
      );
      if (changed) edit.set(["collections", request.collection, "members"], members);
      const workspace = yield* readWorkspaceUnlocked();
      const state = yield* State;
      const affected = yield* membershipBatchAffected({
        workspace: workspace.view,
        capture: workspace.capture,
        state: yield* state.read(),
        inputs: edit.inputs,
        proposed: { file: edit.file, value: edit.proposed() },
      });
      if (!sameMembershipAffected(request.reviewedAffected, affected))
        return yield* new ConfigConflict({ message: "Membership impact changed after review" });
      return {};
    }),
  );
});

export const importMembers = Effect.fnUntraced(function* (request: ImportMembersRequest) {
  return yield* writeConfig(request.level, (edit) =>
    Effect.gen(function* () {
      yield* parseQualifiedName(request.from);
      yield* parseQualifiedName(request.into);
      const workspace = yield* readWorkspaceUnlocked();
      const state = yield* State;
      const resolved = yield* resolveEffectiveCollections({
        workspace: workspace.view,
        capture: workspace.capture,
        state: yield* state.read(),
        inputs: edit.inputs,
      });
      const source = resolved.members.get(request.from);
      if (!source)
        return yield* new ReferenceNotFound({
          message: `Collection not found: ${request.from}`,
        });
      const target =
        (yield* collection(edit, {
          level: request.level,
          collection: request.into,
        })).members ?? {};
      const delta = importDelta(
        target,
        [...source].map(([name, address]) => ({ name, address })),
      );
      if (delta.conflicts.length)
        return yield* new ExposureConflict({
          message: `Collection member conflict: ${delta.conflicts[0]!.name}`,
        });
      for (const { name, address } of delta.additions)
        edit.set(["collections", request.into, "members", name], address);
      return {};
    }),
  );
});

export const addReference = Effect.fnUntraced(function* (request: AddReferenceRequest) {
  return yield* writeConfig(request.level, (edit) =>
    Effect.gen(function* () {
      yield* parseQualifiedName(request.target);
      yield* parseNameSegment(request.name);
      if ((yield* collection(edit, request)).references?.[request.name])
        return yield* new ConfigConflict({ message: "Reference name already exists" });
      edit.set(["collections", request.collection, "references", request.name], {
        collection: request.target,
        description: request.description,
      });
      return {};
    }),
  );
});

export const removeReference = Effect.fnUntraced(function* (request: RemoveReferenceRequest) {
  return yield* writeConfig(request.level, (edit) =>
    Effect.gen(function* () {
      yield* parseNameSegment(request.name);
      const reference = (yield* collection(edit, request)).references?.[request.name];
      if (!reference) return yield* new ReferenceNotFound({ message: "Reference not found" });
      if (
        request.expected &&
        (reference.collection !== request.expected.collection ||
          reference.description !== request.expected.description)
      )
        return yield* new ConfigConflict({ message: "Reference changed after preview" });
      edit.set(["collections", request.collection, "references", request.name], undefined);
      return {};
    }),
  );
});

export const setLink = Effect.fnUntraced(function* (request: SetLinkRequest) {
  return yield* writeConfig(request.level, (edit) =>
    Effect.gen(function* () {
      const links = yield* changedLinks(
        (yield* collection(edit, request)).links ?? [],
        request.target,
        request.linked,
      );
      edit.set(["collections", request.collection, "links"], links);
      return {};
    }),
  );
});

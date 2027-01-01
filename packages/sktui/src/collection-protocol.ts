import * as api from "@skctl/core";
import { Effect, Equivalence } from "effect";

export type CollectionPreviewIntent =
  | ({ readonly kind: "collection-rename" } & api.CollectionRenameRequest)
  | ({ readonly kind: "add-to-collection" } & api.AddMemberRequest)
  | ({
      readonly kind: "membership-removal";
      readonly expectedAddress: api.SkillAddress;
    } & Parameters<typeof api.previewMembershipRemoval>[0])
  | ({ readonly kind: "membership-batch" } & api.MemberEditRequest)
  | ({ readonly kind: "collection-import" } & api.ImportMembersRequest)
  | ({ readonly kind: "reference-add" } & api.AddReferenceRequest)
  | ({ readonly kind: "reference-remove" } & api.RemoveReferenceRequest)
  | ({ readonly kind: "link-change" } & api.SetLinkRequest)
  | ({ readonly kind: "collection-use" } & api.SetUseRequest)
  | ({ readonly kind: "collection-removal" } & api.CollectionRequest);
export type CollectionIntent =
  | CollectionPreviewIntent
  | ({ readonly kind: "collection-create" } & api.CreateCollectionRequest);
export type AddMembershipPreviewRequest = Extract<
  CollectionPreviewIntent,
  { kind: "add-to-collection" }
>;
export type CollectionReview = Effect.Success<ReturnType<typeof previewCollection>>;

type CollectionPreviewCore = Pick<
  typeof api,
  | "previewAddToCollection"
  | "previewMembershipRemoval"
  | "previewMembershipBatch"
  | "previewImport"
  | "previewAddReference"
  | "previewRemoveReference"
  | "previewLinkChange"
  | "previewCollectionRemoval"
  | "previewCollectionUse"
  | "previewCollectionRename"
>;

const previewConflict = () =>
  new api.TransactionConflict({
    message: "Collection preview no longer matches the selected structural intent",
  });

const sameOwner = (left: api.ConfigDeclarationOwner, right: api.ConfigDeclarationOwner) =>
  left.level === right.level &&
  left.file === right.file &&
  left.pointer === right.pointer &&
  left.namespace === right.namespace &&
  !left.contribution &&
  !right.contribution;

function matchesDeclaration(request: api.CollectionRequest, owner: api.ConfigDeclarationOwner) {
  return (
    owner.level === request.level &&
    !owner.contribution &&
    (!request.expectedOwner || sameOwner(owner, request.expectedOwner))
  );
}

function matchesLinkOwner(request: api.SetLinkRequest, owner?: api.ConfigDeclarationOwner) {
  if (!owner || owner.level !== request.level || owner.contribution) return false;
  const expected = request.expectedOwner;
  if (!expected) return true;
  // Core reports the indexed Link. Publication checks its enclosing Collection declaration.
  if (expected.pointer !== `/collections/${request.collection}`) return false;
  if (sameOwner(owner, expected)) return true;
  const pointer = owner.pointer.replace(/\/links\/(?:0|[1-9]\d*)$/u, "");
  return sameOwner({ ...owner, pointer }, expected);
}

function matchesReference(
  intent: Extract<CollectionPreviewIntent, { kind: "reference-add" | "reference-remove" }>,
  impact: api.ReferenceImpact,
) {
  if (
    impact.kind !== "reference" ||
    impact.collection !== intent.collection ||
    impact.name !== intent.name ||
    impact.decision.kind !== "direct" ||
    !impact.owner ||
    !sameOwner(impact.owner, impact.decision.owner) ||
    !matchesDeclaration(intent, impact.owner)
  )
    return false;
  if (intent.kind === "reference-add")
    return (
      impact.referencedCollection === intent.target && impact.description === intent.description
    );
  return (
    !intent.expected ||
    (impact.referencedCollection === intent.expected.collection &&
      impact.description === intent.expected.description)
  );
}

const sameCollections = Equivalence.Array(Equivalence.String);

/** Keep the selected intent paired with the exact preview passed back on confirmation. */
export const previewCollection = Effect.fnUntraced(function* (
  core: CollectionPreviewCore,
  intent: CollectionPreviewIntent,
  id: string,
) {
  switch (intent.kind) {
    case "collection-rename": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewCollectionRename(request);
      if (
        impact.kind !== kind ||
        impact.collection !== intent.collection ||
        impact.target !== intent.target
      )
        return yield* previewConflict();
      return { kind, id, intent, impact } as const;
    }
    case "add-to-collection": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewAddToCollection(request);
      if (
        impact.kind !== kind ||
        impact.collection !== intent.collection ||
        !api.sameSkillAddress(impact.address, intent.address)
      )
        return yield* previewConflict();
      if (impact.decision.kind === "direct") {
        if (
          !impact.intent ||
          !matchesDeclaration(intent, impact.decision.owner) ||
          !sameOwner(impact.intent.owner, impact.decision.owner) ||
          !api.sameSkillAddress(impact.intent.address, intent.address) ||
          impact.intent.stableEntryName !== intent.name
        )
          return yield* previewConflict();
      } else if (
        impact.decision.kind !== "repository-derived" ||
        impact.createDirectContribution?.collection !== intent.collection ||
        impact.allowed
      )
        return yield* previewConflict();
      return { kind, id, intent, impact } as const;
    }
    case "membership-removal": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewMembershipRemoval(request);
      if (
        impact.kind !== kind ||
        impact.collection !== intent.collection ||
        impact.name !== intent.name ||
        (impact.allowed && impact.decision.kind !== "direct") ||
        !impact.affected.some((entry) =>
          api.sameSkillAddress(entry.address, intent.expectedAddress),
        )
      )
        return yield* previewConflict();
      if (impact.decision.kind === "direct") {
        const { owner } = impact.decision;
        const expected = intent.expectedOwner;
        const collection = `/collections/${intent.collection}`;
        const actual =
          expected?.pointer === collection &&
          owner.pointer === `${collection}/members/${intent.name}`
            ? { ...owner, pointer: collection }
            : owner;
        if (
          owner.contribution ||
          (intent.level && owner.level !== intent.level) ||
          (expected && !sameOwner(actual, expected))
        )
          return yield* previewConflict();
      }
      return { kind, id, intent, impact } as const;
    }
    case "membership-batch": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewMembershipBatch(request);
      if (
        impact.kind !== kind ||
        impact.collection !== intent.collection ||
        impact.decision.kind !== "direct" ||
        !matchesDeclaration(intent, impact.decision.owner) ||
        impact.additions.length !== intent.additions.length ||
        impact.removals.length !== intent.removals.length ||
        !impact.additions.every((entry, index) => {
          const requested = intent.additions[index];
          return (
            !!requested &&
            entry.name === requested.name.normalize("NFC") &&
            api.sameSkillAddress(entry.address, requested.address)
          );
        }) ||
        !impact.removals.every((entry, index) => {
          const requested = intent.removals[index];
          return (
            !!requested &&
            entry.name === requested.name.normalize("NFC") &&
            api.sameSkillAddress(entry.expectedAddress, requested.expectedAddress)
          );
        })
      )
        return yield* previewConflict();
      return { kind, id, intent, impact } as const;
    }
    case "collection-import": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewImport(request);
      if (
        impact.kind !== kind ||
        impact.source !== intent.from ||
        impact.destination !== intent.into ||
        impact.owner?.level !== intent.level
      )
        return yield* previewConflict();
      return { kind, id, intent, impact } as const;
    }
    case "reference-add": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewAddReference(request);
      if (!matchesReference(intent, impact)) return yield* previewConflict();
      return { kind, id, intent, impact } as const;
    }
    case "reference-remove": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewRemoveReference(request);
      if (!matchesReference(intent, impact)) return yield* previewConflict();
      return { kind, id, intent, impact } as const;
    }
    case "link-change": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewLinkChange(request);
      if (
        impact.kind !== kind ||
        impact.collection !== intent.collection ||
        impact.target !== intent.target ||
        impact.linked !== intent.linked ||
        !matchesLinkOwner(intent, impact.owner)
      )
        return yield* previewConflict();
      return { kind, id, intent, impact } as const;
    }
    case "collection-use": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewCollectionUse(request);
      if (
        impact.kind !== kind ||
        impact.owner.level !== intent.level ||
        !sameCollections(impact.newCollections, intent.collections)
      )
        return yield* previewConflict();
      return { kind, id, intent, impact } as const;
    }
    case "collection-removal": {
      const { kind, ...request } = intent;
      const { value: impact } = yield* core.previewCollectionRemoval(request);
      if (
        impact.kind !== kind ||
        impact.decision?.kind !== "direct" ||
        impact.owner?.pointer !== `/collections/${intent.collection}` ||
        !sameOwner(impact.owner, impact.decision.owner) ||
        !matchesDeclaration(intent, impact.owner)
      )
        return yield* previewConflict();
      return { kind, id, intent, impact } as const;
    }
  }
});

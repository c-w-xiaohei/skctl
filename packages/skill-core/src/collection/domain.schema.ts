import { Schema } from "effect";
import {
  configDeclarationOwnerSchema as owner,
  configLevelSchema,
  configWriteResultSchema,
  discloseLevelSchema,
} from "../config/schema";
import { skillAddressSchema as address } from "../source/schema";
import { collectionSchema, referenceSchema } from "./schema";

export const memberOriginPathSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("direct"),
    collection: Schema.String,
    entryName: Schema.String,
    owner: Schema.optionalKey(owner),
  }),
  Schema.Struct({
    kind: Schema.Literal("via-link"),
    links: Schema.Array(
      Schema.Struct({
        collection: Schema.String,
        linkedCollection: Schema.String,
        owner: Schema.optionalKey(owner),
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("repository-derived"),
    repository: Schema.String,
    source: Schema.String,
    path: Schema.String,
  }),
]);
const paths = Schema.Array(memberOriginPathSchema);
export const resolvedMemberSchema = Schema.Struct({ address, paths });
export const installedIdentitySchema = Schema.Struct({
  ...address.fields,
  name: Schema.String,
  repository: Schema.optionalKey(Schema.String),
});
const repository = Schema.Struct({
  derived: Schema.Boolean,
  producers: Schema.Array(address),
});
const members = Schema.Array(
  Schema.Struct({ ...resolvedMemberSchema.fields, name: Schema.String }),
);
export const collectionViewSchema = Schema.Struct({
  id: Schema.String,
  description: Schema.optionalKey(Schema.String),
  instructions: collectionSchema.fields.instructions,
  declared: Schema.Array(owner),
  repository,
  members,
  references: Schema.Array(
    Schema.Struct({ ...referenceSchema.fields, name: Schema.String, owner }),
  ),
  links: Schema.Array(Schema.Struct({ collection: Schema.String, owner })),
});
export const impactBlockerSchema = Schema.Union([
  Schema.Struct({ reason: Schema.Literal("installed"), address }),
  Schema.Struct({ reason: Schema.Literal("membership"), owner }),
  Schema.Struct({
    reason: Schema.Literals(["use", "reference", "link"]),
    owner: Schema.optionalKey(owner),
  }),
  Schema.Struct({ reason: Schema.Literal("cycle"), collections: Schema.Array(Schema.String) }),
  Schema.Struct({
    reason: Schema.Literal("conflict"),
    name: Schema.optionalKey(Schema.String),
    existing: resolvedMemberSchema,
    proposed: resolvedMemberSchema,
  }),
  Schema.Struct({
    reason: Schema.Literal("incomplete"),
    owner: Schema.optionalKey(owner),
    collections: Schema.optionalKey(Schema.Array(Schema.String)),
    installed: Schema.optionalKey(Schema.Array(address)),
  }),
]);
const blockers = Schema.Array(impactBlockerSchema);
export const identityWorkspaceSchema = Schema.Struct({
  scope: Schema.Literal("captured-workspace"),
  limitation: Schema.String,
  baseline: Schema.String,
});
export const collectionRenameRequestSchema = Schema.Struct({
  collection: Schema.String,
  target: Schema.String,
});
export const collectionRenameImpactSchema = Schema.Struct({
  ...identityWorkspaceSchema.fields,
  kind: Schema.Literal("collection-rename"),
  collection: Schema.String,
  target: Schema.String,
  declarations: Schema.Array(owner),
  references: Schema.Array(
    Schema.Struct({ kind: Schema.Literals(["use", "reference", "link"]), owner }),
  ),
  addresses: Schema.Array(Schema.Struct({ before: Schema.String, after: Schema.String })),
  blockers: Schema.Array(
    Schema.Struct({
      reason: Schema.Literals([
        "incomplete",
        "missing",
        "collision",
        "repository-derived",
        "immutable",
      ]),
      owner: Schema.optionalKey(owner),
    }),
  ),
  allowed: Schema.Boolean,
});
export const reviewedCollectionRenameRequestSchema = Schema.Struct({
  ...collectionRenameRequestSchema.fields,
  reviewedImpact: collectionRenameImpactSchema,
});
export const membershipAffectedSchema = Schema.Struct({
  ...resolvedMemberSchema.fields,
  selector: Schema.String,
});
const affected = Schema.Array(membershipAffectedSchema);
export const collectionEditDecisionSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("direct"), owner }),
  Schema.Struct({ kind: Schema.Literal("contributed"), owner }),
  Schema.Struct({
    kind: Schema.Literal("repository-derived"),
    producers: repository.fields.producers,
  }),
  Schema.Struct({ kind: Schema.Literal("via-link"), paths }),
  Schema.Struct({ kind: Schema.Literal("missing") }),
]);
export const collectionRequestSchema = Schema.Struct({
  level: configLevelSchema,
  collection: Schema.String,
  expectedOwner: Schema.optional(owner),
});
export const createCollectionRequestSchema = Schema.Struct({
  level: configLevelSchema,
  collection: Schema.String,
  description: collectionSchema.fields.description,
});
export const setCollectionContentRequestSchema = Schema.Struct({
  ...collectionRequestSchema.fields,
  description: Schema.optional(
    Schema.NullOr(Schema.requiredKey(collectionSchema.fields.description)),
  ),
  instructions: Schema.optional(
    Schema.NullOr(Schema.requiredKey(collectionSchema.fields.instructions)),
  ),
});
export const addMemberRequestSchema = Schema.Struct({
  ...collectionRequestSchema.fields,
  name: Schema.String,
  address,
});
export const removeMemberRequestSchema = Schema.Struct({
  ...collectionRequestSchema.fields,
  name: Schema.String,
  expectedAddress: Schema.optional(address),
});
export const memberEditRequestSchema = Schema.Struct({
  ...collectionRequestSchema.fields,
  additions: Schema.Array(Schema.Struct({ name: Schema.String, address })),
  removals: Schema.Array(Schema.Struct({ name: Schema.String, expectedAddress: address })),
});
export const reviewedMemberEditRequestSchema = Schema.Struct({
  ...memberEditRequestSchema.fields,
  reviewedAffected: affected,
});
export const importMembersRequestSchema = Schema.Struct({
  level: configLevelSchema,
  from: Schema.String,
  into: Schema.String,
});
export const addReferenceRequestSchema = Schema.Struct({
  ...collectionRequestSchema.fields,
  name: Schema.String,
  target: Schema.String,
  description: Schema.String,
});
export const removeReferenceRequestSchema = Schema.Struct({
  ...collectionRequestSchema.fields,
  name: Schema.String,
  expected: Schema.optional(referenceSchema),
});
export const setLinkRequestSchema = Schema.Struct({
  ...collectionRequestSchema.fields,
  target: Schema.String,
  linked: Schema.Boolean,
});
const useCollectionIds = Schema.Array(Schema.String);
export const collectionUseImpactSchema = Schema.Struct({
  kind: Schema.Literal("collection-use"),
  // The baseline hashes byte-exact evidence, so a missing-then-created file is exactly as visible as edited bytes.
  ...identityWorkspaceSchema.fields,
  owner,
  oldCollections: useCollectionIds,
  newCollections: useCollectionIds,
  affectedSelectors: affected,
  newlyExposed: affected,
  removedAtOwner: affected,
  retained: Schema.Array(
    Schema.Struct({
      selector: Schema.String,
      address,
      alternateOwners: Schema.Array(owner),
    }),
  ),
  alternateOwners: Schema.Array(owner),
  currentComplete: Schema.Boolean,
  proposedComplete: Schema.Boolean,
  blockers,
  allowed: Schema.Boolean,
});
export const setUseRequestSchema = Schema.Struct({
  level: configLevelSchema,
  collections: useCollectionIds,
  reviewedImpact: Schema.optionalKey(collectionUseImpactSchema),
});
export const useCollectionRequestSchema = Schema.Struct({
  level: configLevelSchema,
  collection: Schema.String,
  disclose: Schema.optionalKey(discloseLevelSchema),
  description: Schema.optionalKey(Schema.String),
});
export const addSkillUseRequestSchema = Schema.Struct({
  level: configLevelSchema,
  address,
  alias: Schema.optionalKey(Schema.String),
  disclose: Schema.optionalKey(discloseLevelSchema),
  description: Schema.optionalKey(Schema.String),
});
export const removeSkillUseRequestSchema = Schema.Struct({
  level: configLevelSchema,
  alias: Schema.String,
});
export const useWriteResultSchema = Schema.Struct({
  ...configWriteResultSchema.fields,
  use: Schema.Struct({
    before: useCollectionIds,
    after: useCollectionIds,
  }),
});
export const linkChangeImpactSchema = Schema.Struct({
  kind: Schema.Literal("link-change"),
  collection: Schema.String,
  target: Schema.String,
  owner: Schema.optionalKey(owner),
  linkedOwner: Schema.optionalKey(owner),
  linked: Schema.Boolean,
  members,
  disappearingSelectors: affected,
  retainedSelectors: affected,
  blockers,
  allowed: Schema.Boolean,
});
export const addToCollectionImpactSchema = Schema.Struct({
  kind: Schema.Literal("add-to-collection"),
  collection: Schema.String,
  address,
  decision: collectionEditDecisionSchema,
  intent: Schema.optionalKey(Schema.Struct({ owner, stableEntryName: Schema.String, address })),
  createDirectContribution: Schema.optionalKey(
    Schema.Struct({
      collection: Schema.String,
      eligibleLevels: Schema.Array(configLevelSchema),
    }),
  ),
  existing: members,
  blockers,
  allowed: Schema.Boolean,
});
export const membershipRemovalImpactSchema = Schema.Struct({
  kind: Schema.Literal("membership-removal"),
  collection: Schema.String,
  name: Schema.String,
  decision: collectionEditDecisionSchema,
  affected,
  retained: Schema.Array(Schema.Struct({ selector: Schema.String, paths })),
  disappearing: affected,
  linkActions: Schema.Array(Schema.Struct({ owner: Schema.optionalKey(owner), paths })),
  allowed: Schema.Boolean,
});
export const membershipBatchImpactSchema = Schema.Struct({
  kind: Schema.Literal("membership-batch"),
  collection: Schema.String,
  decision: collectionEditDecisionSchema,
  additions: memberEditRequestSchema.fields.additions,
  removals: memberEditRequestSchema.fields.removals,
  affected,
  blockers,
  effectful: Schema.Boolean,
  allowed: Schema.Boolean,
});
export const importImpactSchema = Schema.Struct({
  kind: Schema.Literal("collection-import"),
  source: Schema.String,
  destination: Schema.String,
  owner: Schema.optionalKey(owner),
  additions: memberEditRequestSchema.fields.additions,
  skipped: memberEditRequestSchema.fields.additions,
  conflicts: blockers,
  allowed: Schema.Boolean,
});
export const referenceImpactSchema = Schema.Struct({
  kind: Schema.Literal("reference"),
  collection: Schema.String,
  name: Schema.String,
  referencedCollection: Schema.String,
  description: Schema.String,
  owner: Schema.optionalKey(owner),
  decision: collectionEditDecisionSchema,
  allowed: Schema.Boolean,
});
export const collectionRemovalImpactSchema = Schema.Struct({
  kind: Schema.Literal("collection-removal"),
  owner: Schema.optionalKey(owner),
  decision: Schema.optionalKey(
    Schema.Union([
      collectionEditDecisionSchema.members[0]!,
      collectionEditDecisionSchema.members[1]!,
      collectionEditDecisionSchema.members[2]!,
      collectionEditDecisionSchema.members[4]!,
    ]),
  ),
  repository,
  disappearingSelectors: affected,
  retainedSelectors: affected,
  blockers,
  allowed: Schema.Boolean,
});
const collectionViewInspectionFields = collectionViewSchema.mapFields((fields) => {
  const {
    id,
    description,
    instructions,
    declared,
    members: viewMembers,
    references,
    links,
  } = fields;
  return { id, description, instructions, declared, members: viewMembers, references, links };
});
export const collectionInspectionSchema = Schema.Struct({
  ...collectionViewInspectionFields.fields,
  catalogPreview: Schema.Struct({
    skills: Schema.Number,
    linkedSkills: Schema.Number,
    collections: Schema.Number,
  }),
  disclosure: Schema.Struct({
    available: Schema.Boolean,
    useRoot: Schema.Boolean,
    referenceReachable: Schema.Boolean,
  }),
});

export type CollectionRenameRequest = typeof collectionRenameRequestSchema.Type;
export type CollectionRenameImpact = typeof collectionRenameImpactSchema.Type;
export type ReviewedCollectionRenameRequest = typeof reviewedCollectionRenameRequestSchema.Type;
export type CollectionView = typeof collectionViewSchema.Type;
export type UseWriteResult = typeof useWriteResultSchema.Type;
export type ImpactBlocker = typeof impactBlockerSchema.Type;
export type LinkChangeImpact = typeof linkChangeImpactSchema.Type;
export type CollectionEditDecision = typeof collectionEditDecisionSchema.Type;
export type AddToCollectionImpact = typeof addToCollectionImpactSchema.Type;
export type MembershipRemovalImpact = typeof membershipRemovalImpactSchema.Type;
export type MembershipAffected = typeof membershipAffectedSchema.Type;
export type MembershipBatchImpact = typeof membershipBatchImpactSchema.Type;
export type ImportImpact = typeof importImpactSchema.Type;
export type ReferenceImpact = typeof referenceImpactSchema.Type;
export type CollectionUseImpact = typeof collectionUseImpactSchema.Type;
export type CollectionRemovalImpact = typeof collectionRemovalImpactSchema.Type;
export type CollectionInspection = typeof collectionInspectionSchema.Type;
export type CollectionRequest = typeof collectionRequestSchema.Type;
export type CreateCollectionRequest = typeof createCollectionRequestSchema.Type;
export type SetCollectionContentRequest = typeof setCollectionContentRequestSchema.Type;
export type AddMemberRequest = typeof addMemberRequestSchema.Type;
export type RemoveMemberRequest = typeof removeMemberRequestSchema.Type;
export type MemberEditRequest = typeof memberEditRequestSchema.Type;
export type ReviewedMemberEditRequest = typeof reviewedMemberEditRequestSchema.Type;
export type ImportMembersRequest = typeof importMembersRequestSchema.Type;
export type AddReferenceRequest = typeof addReferenceRequestSchema.Type;
export type RemoveReferenceRequest = typeof removeReferenceRequestSchema.Type;
export type SetLinkRequest = typeof setLinkRequestSchema.Type;
export type SetUseRequest = typeof setUseRequestSchema.Type;
export type UseCollectionRequest = typeof useCollectionRequestSchema.Type;
export type AddSkillUseRequest = typeof addSkillUseRequestSchema.Type;
export type RemoveSkillUseRequest = typeof removeSkillUseRequestSchema.Type;

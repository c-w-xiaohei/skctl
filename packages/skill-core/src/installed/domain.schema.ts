import { Schema } from "effect";
import { skillAddressSchema as address } from "../source/schema";
import { configDeclarationOwnerSchema as owner } from "../config/schema";
import {
  impactBlockerSchema,
  membershipAffectedSchema,
  identityWorkspaceSchema,
} from "../collection/domain.schema";
import {
  discoveredSkillCandidateSchema,
  sourceBindingViewSchema,
  sourceFileChangeSchema,
} from "../source/domain.schema";

export const uninstallImpactSchema = Schema.Struct({
  kind: Schema.Literal("uninstall"),
  installed: Schema.Array(address),
  directMemberships: Schema.Array(owner),
  disappearingSelectors: Schema.Array(membershipAffectedSchema),
  retainedSelectors: Schema.Array(membershipAffectedSchema),
  blockers: Schema.Array(impactBlockerSchema),
  allowed: Schema.Boolean,
});
export const rebindImpactSchema = Schema.Struct({
  ...identityWorkspaceSchema.fields,
  kind: Schema.Literal("rebind"),
  address,
  owner: Schema.String,
  ownerPath: Schema.String,
  proof: Schema.Literals(["proven", "distinct", "unprovable"]),
  identity: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("local"),
        canonicalOrigin: Schema.String,
        originRelativeSkillRoot: Schema.String,
        localRoot: Schema.String,
      }),
      Schema.Struct({
        kind: Schema.Literal("remote"),
        canonicalOrigin: Schema.String,
        originRelativeSkillRoot: Schema.String,
      }),
    ]),
  ),
  directMemberships: Schema.Array(
    Schema.Struct({
      collection: Schema.String,
      name: Schema.String,
      owner,
      before: address,
      after: address,
    }),
  ),
  blockers: Schema.Array(
    Schema.Struct({
      reason: Schema.Literals(["immutable", "collision"]),
      owner: Schema.optionalKey(owner),
    }),
  ),
  allowed: Schema.Boolean,
});
const candidates = Schema.Array(discoveredSkillCandidateSchema);
export const updateObservationSchema = Schema.Struct({
  source: Schema.String,
  kind: sourceBindingViewSchema.fields.kind,
  baseline: Schema.String,
  exactRevision: Schema.optionalKey(Schema.String),
  observedAt: Schema.optionalKey(Schema.Number),
  refreshError: Schema.optionalKey(Schema.String),
  changed: candidates,
  added: candidates,
  removed: candidates,
  unchanged: candidates,
});
export const updatePreviewSchema = Schema.Union([
  Schema.Struct({
    address,
    status: Schema.Literal("unavailable"),
    reason: Schema.Literal("local-live-content"),
  }),
  Schema.Struct({
    address,
    status: Schema.Literal("ready"),
    installedRevision: Schema.optionalKey(Schema.String),
    targetRevision: Schema.String,
    removed: Schema.Boolean,
    files: Schema.Array(sourceFileChangeSchema),
  }),
]);
export const rebindRequestSchema = Schema.Struct({
  ...address.fields,
  owner: Schema.String,
  ownerPath: Schema.optional(Schema.String),
});
export const reviewedRebindRequestSchema = Schema.Struct({
  ...rebindRequestSchema.fields,
  reviewedImpact: rebindImpactSchema,
});
export const installedSelectionSchema = Schema.Struct({
  source: Schema.String,
  paths: Schema.Array(Schema.String),
});
export const installRequestSchema = Schema.Struct({
  ...installedSelectionSchema.fields,
  exactRevision: Schema.optional(Schema.String),
});
export const updateRequestSchema = Schema.Struct({
  ...installRequestSchema.fields,
  remove: Schema.optional(installedSelectionSchema.fields.paths),
  expectedBaseline: Schema.optional(Schema.String),
});

export type UninstallImpact = typeof uninstallImpactSchema.Type;
export type RebindImpact = typeof rebindImpactSchema.Type;
export type UpdateObservation = typeof updateObservationSchema.Type;
export type UpdateFileChange = typeof sourceFileChangeSchema.Type;
export type UpdatePreview = typeof updatePreviewSchema.Type;
export type RebindRequest = typeof rebindRequestSchema.Type;
export type ReviewedRebindRequest = typeof reviewedRebindRequestSchema.Type;
export type InstalledSelection = typeof installedSelectionSchema.Type;
export type InstallRequest = typeof installRequestSchema.Type;
export type UpdateRequest = typeof updateRequestSchema.Type;

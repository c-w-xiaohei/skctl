import { Schema } from "effect";
import {
  configDeclarationOwnerSchema,
  configSourceContributionRefSchema,
  declarationProvenanceSchema,
  proxyUrlSchema,
  configLevelSchema,
} from "../config/schema";
import { sourceBindingSchema, skillAddressSchema } from "./schema";
import { impactBlockerSchema } from "../collection/domain.schema";

export const sourceNetworkSchema = Schema.Struct({ proxy: Schema.optionalKey(proxyUrlSchema) });
export const sourceBindingViewSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["local", "git", "github"]),
  origin: Schema.String,
  root: Schema.String,
  ref: Schema.optionalKey(Schema.String),
  provenance: declarationProvenanceSchema,
  contribution: Schema.optionalKey(configSourceContributionRefSchema),
  selectors: Schema.Array(Schema.String),
});
export const skillProvenanceSchema = Schema.Struct({
  source: Schema.String,
  origin: Schema.Literals(["local", "git"]),
  declaration: Schema.optionalKey(declarationProvenanceSchema),
  stability: Schema.Literals(["mutable-local", "immutable"]),
  revision: Schema.optionalKey(Schema.String),
});
export const skillSourceRefSchema = Schema.Struct({
  id: Schema.String,
  owner: configDeclarationOwnerSchema,
});
export const discoveredSkillCandidateSchema = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  description: Schema.String,
});
export const discoveryObservationSchema = Schema.Struct({
  source: Schema.String,
  kind: sourceBindingViewSchema.fields.kind,
  exactRevision: Schema.optionalKey(Schema.String),
  candidates: Schema.Array(discoveredSkillCandidateSchema),
});
export const sourceFileChangeSchema = Schema.Struct({
  path: Schema.String,
  status: Schema.Literals(["added", "modified", "deleted"]),
  before: Schema.optionalKey(Schema.Struct({ bytes: Schema.Number, executable: Schema.Boolean })),
  after: Schema.optionalKey(
    Schema.Struct({ bytes: Schema.optionalKey(Schema.Number), executable: Schema.Boolean }),
  ),
  content: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("text"), before: Schema.String, after: Schema.String }),
    Schema.Struct({
      kind: Schema.Literal("unavailable"),
      reason: Schema.Literals(["binary", "too-large", "preview-limit"]),
    }),
  ]),
});
export const registerSourceRequestSchema = Schema.Struct({
  level: configLevelSchema,
  id: Schema.String,
  binding: sourceBindingSchema,
});
export const sourceRemovalRequestSchema = Schema.Struct({
  source: Schema.String,
  level: Schema.optional(configLevelSchema),
  expectedOwner: Schema.optional(configDeclarationOwnerSchema),
});
export const sourceRemovalImpactSchema = Schema.Struct({
  kind: Schema.Literal("source-removal"),
  source: Schema.String,
  owner: Schema.optionalKey(configDeclarationOwnerSchema),
  installed: Schema.Array(skillAddressSchema),
  repairs: Schema.Array(
    Schema.Struct({
      address: skillAddressSchema,
      actions: Schema.Tuple([Schema.Literal("rebind"), Schema.Literal("uninstall")]),
    }),
  ),
  blockers: Schema.Array(impactBlockerSchema),
  allowed: Schema.Boolean,
});

export type SourceNetwork = typeof sourceNetworkSchema.Type;
export type SourceBindingView = typeof sourceBindingViewSchema.Type;
export type SkillProvenance = typeof skillProvenanceSchema.Type;
export type SkillSourceRef = typeof skillSourceRefSchema.Type;
export type DiscoveredSkillCandidate = typeof discoveredSkillCandidateSchema.Type;
export type DiscoveryObservation = typeof discoveryObservationSchema.Type;
export type SourceFileChange = typeof sourceFileChangeSchema.Type;
export type RegisterSourceRequest = typeof registerSourceRequestSchema.Type;
export type SourceRemovalRequest = typeof sourceRemovalRequestSchema.Type;
export type SourceRemovalImpact = typeof sourceRemovalImpactSchema.Type;

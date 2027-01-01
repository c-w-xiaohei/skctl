import { Schema } from "effect";
import { configDeclarationOwnerSchema as owner } from "./schema";
import { skillAddressSchema, sourceBindingSchema } from "../source/schema";
import { sourceBindingViewSchema } from "../source/domain.schema";
import { impactBlockerSchema } from "../collection/domain.schema";

const collections = Schema.Array(Schema.Struct({ id: Schema.String, owner }));
export const configSourceViewSchema = Schema.Struct({
  id: Schema.String,
  owner,
  binding: sourceBindingSchema,
  adoption: Schema.Union([
    Schema.Struct({ status: Schema.Literal("live") }),
    Schema.Struct({ status: Schema.Literal("not-adopted") }),
    Schema.Struct({ status: Schema.Literal("adopted"), commit: Schema.String }),
  ]),
  contributed: Schema.Struct({
    sources: Schema.Array(sourceBindingViewSchema),
    collections,
  }),
});
const contributionBinding = sourceBindingViewSchema.mapFields((fields) => {
  const { kind, origin, root, ref } = fields;
  return { kind, origin, root, ref };
});
export const configSourceContributionImpactSchema = Schema.Struct({
  sources: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      owner,
      binding: contributionBinding,
    }),
  ),
  collections,
});
const sources = configSourceContributionImpactSchema.fields.sources;
export const configSourceDeltaImpactSchema = Schema.Struct({
  addedSources: sources,
  changedSources: sources,
  removedSources: sources,
  addedCollections: collections,
  changedCollections: collections,
  removedCollections: collections,
});
export const configSourceImpactSchema = Schema.Struct({
  kind: Schema.Literals(["config-source-adopt", "config-source-forget", "config-source-removal"]),
  id: Schema.String,
  owner,
  binding: sourceBindingSchema,
  currentAppliedCommit: Schema.optionalKey(Schema.String),
  exactRevision: Schema.optionalKey(Schema.String),
  declarationRetained: Schema.Boolean,
  contributions: configSourceContributionImpactSchema,
  delta: configSourceDeltaImpactSchema,
  affectedInstalled: Schema.Array(skillAddressSchema),
  disappearingSelectors: Schema.Array(Schema.String),
  blockers: Schema.Array(impactBlockerSchema),
  allowed: Schema.Boolean,
});
export const configSourceObservationSchema = Schema.Struct({
  id: Schema.String,
  kind: sourceBindingViewSchema.fields.kind,
  exactRevision: Schema.optionalKey(Schema.String),
  contributions: configSourceContributionImpactSchema,
});
export const adoptConfigRequestSchema = Schema.Struct({
  id: Schema.String,
  exactRevision: Schema.String,
  observation: Schema.optional(configSourceObservationSchema),
});

export type ConfigSourceView = typeof configSourceViewSchema.Type;
export type ConfigSourceContributionImpact = typeof configSourceContributionImpactSchema.Type;
export type ConfigSourceDeltaImpact = typeof configSourceDeltaImpactSchema.Type;
export type ConfigSourceImpact = typeof configSourceImpactSchema.Type;
export type ConfigSourceObservation = typeof configSourceObservationSchema.Type;
export type AdoptConfigRequest = typeof adoptConfigRequestSchema.Type;

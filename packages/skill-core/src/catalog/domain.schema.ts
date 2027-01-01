import { Schema } from "effect";
import { configDeclarationOwnerSchema, discloseLevelSchema } from "../config/schema";
import { diagnosticSchema } from "../shared";
import { discoveredSkillCandidateSchema } from "../source/domain.schema";
import { collectionSchema } from "../collection/schema";

const candidateWithoutPath = discoveredSkillCandidateSchema.mapFields((fields) => {
  const { name, description } = fields;
  return { name, description };
});
export const catalogSkillSchema = Schema.Struct({
  ...candidateWithoutPath.fields,
  selector: Schema.String,
});
export const managedAgentViewSchema = Schema.Struct({
  status: Schema.Literals(["available", "unavailable"]),
  integration: Schema.Array(configDeclarationOwnerSchema),
  use: Schema.Array(configDeclarationOwnerSchema),
  reasons: Schema.Array(diagnosticSchema),
  catalog: Schema.Array(
    Schema.Struct({
      ...catalogSkillSchema.fields,
      aliases: Schema.Array(Schema.String),
    }),
  ),
});
export const browseCatalogRequestSchema = Schema.Struct({
  collection: Schema.optional(Schema.String),
});
/** Entries without a body request carry no disclosure key at all, so a workspace with no body settings renders byte-identically to the legacy catalog. */
export const entryDisclosureSchema = Schema.Struct({
  requested: discloseLevelSchema,
  effective: discloseLevelSchema,
  reason: Schema.optionalKey(Schema.Literals(["requested", "unconfirmed", "changed", "unsafe"])),
  body: Schema.optionalKey(Schema.String),
});
export const agentCatalogItemSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("collection"),
    id: Schema.String,
    name: Schema.String,
    description: Schema.optionalKey(Schema.String),
    disclosure: Schema.optionalKey(entryDisclosureSchema),
  }),
  Schema.Struct({
    ...catalogSkillSchema.fields,
    kind: Schema.Literal("skill"),
    disclosure: Schema.optionalKey(entryDisclosureSchema),
  }),
]);
export const agentBrowseProjectionSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("available"),
    scope: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("root") }),
      Schema.Struct({
        kind: Schema.Literal("collection"),
        id: Schema.String,
        instructions: collectionSchema.fields.instructions,
      }),
    ]),
    items: Schema.Array(agentCatalogItemSchema),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String }),
]);
export const searchSkillsRequestSchema = Schema.Struct({
  ...browseCatalogRequestSchema.fields,
  query: Schema.String,
  limit: Schema.optional(Schema.Number),
  recursive: Schema.optional(Schema.Boolean),
});
export const searchSkillsResultSchema = Schema.Struct({
  truncated: Schema.Boolean,
  results: Schema.Array(catalogSkillSchema),
});

/** One coherent snapshot, never concatenated across reads. Body bytes are deliberately absent: the listing is not an expansion channel. */
export const effectiveUseRowSchema = Schema.Struct({
  address: Schema.String,
  kind: Schema.Literals(["collection", "skill"]),
  // Unverifiable evidence degrades fail-closed, so unknown would be a fabricable state and does not exist.
  requested: discloseLevelSchema,
  effective: Schema.Literals(["description", "body"]),
  reason: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  declared: Schema.Array(configDeclarationOwnerSchema),
  sources: Schema.Struct({
    disclose: Schema.NullOr(configDeclarationOwnerSchema),
    description: Schema.NullOr(configDeclarationOwnerSchema),
  }),
});

export type EntryDisclosure = typeof entryDisclosureSchema.Type;
export type EffectiveUseRow = typeof effectiveUseRowSchema.Type;
export type CatalogSkill = typeof catalogSkillSchema.Type;
export type ManagedAgentView = typeof managedAgentViewSchema.Type;
export type BrowseCatalogRequest = typeof browseCatalogRequestSchema.Type;
export type AgentCatalogItem = typeof agentCatalogItemSchema.Type;
export type AgentBrowseProjection = typeof agentBrowseProjectionSchema.Type;
export type SearchSkillsRequest = typeof searchSkillsRequestSchema.Type;
export type SearchSkillsResult = typeof searchSkillsResultSchema.Type;

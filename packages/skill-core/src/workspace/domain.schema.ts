import { Schema } from "effect";
import { diagnosticSchema } from "../shared";
import {
  configDeclarationOwnerSchema as owner,
  configLevelSchema,
  discloseLevelSchema,
} from "../config/schema";
import { configSourceViewSchema } from "../config/domain.schema";
import { sourceBindingViewSchema, skillSourceRefSchema } from "../source/domain.schema";
import { skillAddressSchema } from "../source/schema";
import { skillMetadataSchema } from "../content/domain.schema";
import { collectionViewSchema, memberOriginPathSchema } from "../collection/domain.schema";
import { managedAgentViewSchema } from "../catalog/domain.schema";

const strings = Schema.Array(Schema.String);
const owners = Schema.Array(owner);
const diagnostics = Schema.Array(diagnosticSchema);
const paths = Schema.Array(memberOriginPathSchema);
const directSourceBinding = sourceBindingViewSchema.mapFields((fields) => {
  const { ref: _ref, ...rest } = fields;
  return rest;
});
export const configFileViewSchema = Schema.Struct({
  status: Schema.Literals(["missing", "valid", "invalid", "unreadable"]),
  file: Schema.String,
  problem: Schema.optionalKey(diagnosticSchema),
});
export const configLevelViewSchema = Schema.Struct({
  level: configLevelSchema,
  file: configFileViewSchema,
  direct: Schema.Struct({
    sources: Schema.Array(
      Schema.Struct({
        ...directSourceBinding.fields,
        ref: skillSourceRefSchema,
        trackedRef: Schema.optionalKey(Schema.String),
      }),
    ),
    configSources: Schema.Array(configSourceViewSchema),
    collections: configSourceViewSchema.fields.contributed.fields.collections,
    collectionUse: Schema.Array(Schema.Struct({ collection: Schema.String, owner })),
    integrations: Schema.Array(Schema.Struct({ kind: Schema.Literal("opencode"), owner })),
  }),
  contributed: Schema.Struct({
    sources: Schema.Array(sourceBindingViewSchema),
    collections: strings,
  }),
});
export const installedSkillSelectorViewsSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("complete"),
    values: Schema.Array(
      Schema.Struct({
        selector: Schema.String,
        collection: Schema.String,
        entry: Schema.String,
        paths,
        exposurePaths: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              owner,
              segments: Schema.Array(
                Schema.Struct({
                  collection: Schema.String,
                  reference: Schema.optionalKey(
                    Schema.Struct({ name: Schema.String, target: Schema.String }),
                  ),
                }),
              ),
            }),
          ),
        ),
        useOwners: owners,
      }),
    ),
  }),
  Schema.Struct({ status: Schema.Literal("unavailable") }),
]);
// Null when the value is the object default: a default has no configuration-file source.
const fieldSourcesSchema = Schema.Struct({
  disclose: Schema.NullOr(owner),
  description: Schema.NullOr(owner),
});
export const useEntriesSchema = Schema.Struct({
  collections: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      disclose: discloseLevelSchema,
      description: Schema.optionalKey(Schema.String),
      declared: owners,
      sources: fieldSourcesSchema,
    }),
  ),
  skills: Schema.Array(
    Schema.Struct({
      alias: Schema.String,
      target: skillAddressSchema,
      disclose: discloseLevelSchema,
      description: Schema.optionalKey(Schema.String),
      declared: owners,
      sources: fieldSourcesSchema,
    }),
  ),
});
const effective = {
  sources: Schema.Array(sourceBindingViewSchema),
  collections: strings,
  agent: managedAgentViewSchema,
};
export const workspaceViewSchema = Schema.Struct({
  project: Schema.Struct({
    root: Schema.String,
    resolution: Schema.Literals(["explicit", "nearest-config", "git-root", "global-only"]),
  }),
  configs: Schema.Array(configLevelViewSchema),
  effective: Schema.Union([
    Schema.Struct({
      ...effective,
      status: Schema.Literal("complete"),
      use: strings,
      useEntries: useEntriesSchema,
      managed: Schema.Boolean,
      collectionsView: Schema.Array(collectionViewSchema),
    }),
    Schema.Struct({ ...effective, status: Schema.Literal("unavailable"), reasons: diagnostics }),
  ]),
  installedSkills: Schema.Array(
    Schema.Struct({
      ...skillMetadataSchema.fields,
      address: skillAddressSchema,
      owner: Schema.Struct({
        source: Schema.String,
        health: Schema.Literals(["healthy", "missing", "drifted", "unresolved-config"]),
        relevantLocalRoot: Schema.optionalKey(Schema.String),
        relevantRemoteRevision: Schema.optionalKey(Schema.String),
      }),
      source: Schema.optionalKey(sourceBindingViewSchema),
      collections: Schema.Array(Schema.Struct({ id: Schema.String, entry: Schema.String, paths })),
      selectors: strings,
      selectorViews: installedSkillSelectorViewsSchema,
      primary: Schema.optionalKey(Schema.String),
      aliases: strings,
      problems: diagnostics,
    }),
  ),
  diagnostics,
});

export type ConfigFileView = typeof configFileViewSchema.Type;
export type ConfigLevelView = typeof configLevelViewSchema.Type;
export type InstalledSkillSelectorViews = typeof installedSkillSelectorViewsSchema.Type;
export type WorkspaceView = typeof workspaceViewSchema.Type;

import { Schema } from "effect";
import { sourceBindingSchema } from "../source/schema";
import { collectionSchema } from "../collection/schema";

export const schemaId = "https://skctl.dev/schema.json";
export const configLevelSchema = Schema.Literals(["global", "project", "local"]);
export type ConfigLevel = typeof configLevelSchema.Type;

export const declarationProvenanceSchema = Schema.Struct({
  level: configLevelSchema,
  file: Schema.optionalKey(Schema.String),
  pointer: Schema.optionalKey(Schema.String),
  namespace: Schema.optionalKey(Schema.String),
});
export type DeclarationProvenance = typeof declarationProvenanceSchema.Type;

// Recursive declaration ownership needs one annotated fixed point for TypeScript.
export interface ConfigDeclarationOwner {
  readonly level: ConfigLevel;
  readonly file: string;
  readonly pointer: string;
  readonly namespace?: string;
  readonly contribution?: {
    readonly configSource: ConfigDeclarationOwner;
    readonly declaration: DeclarationProvenance;
  };
}
export const configDeclarationOwnerSchema: Schema.Codec<ConfigDeclarationOwner> = Schema.Struct({
  level: configLevelSchema,
  file: Schema.String,
  pointer: Schema.String,
  namespace: Schema.optionalKey(Schema.String),
  contribution: Schema.optionalKey(
    Schema.Struct({
      configSource: Schema.suspend(
        (): Schema.Codec<ConfigDeclarationOwner> => configDeclarationOwnerSchema,
      ),
      declaration: declarationProvenanceSchema,
    }),
  ),
});

export const configSourceContributionRefSchema = Schema.Struct({
  configSource: configDeclarationOwnerSchema,
  declaration: declarationProvenanceSchema,
});
export type ConfigSourceContributionRef = typeof configSourceContributionRefSchema.Type;

export const configWriteResultSchema = Schema.Struct({
  level: configLevelSchema,
  file: Schema.String,
  changed: Schema.Boolean,
});
export type ConfigWriteResult = typeof configWriteResultSchema.Type;

export const proxyOriginCheck = Schema.makeFilter(
  (value: string) => {
    const literal = /^https?:\/\/([^/?#]+)\/?$/iu.exec(value);
    if (
      !literal ||
      literal[1]!.endsWith(":") ||
      // eslint-disable-next-line no-control-regex -- Proxy URLs must not contain control bytes.
      /\s|[\u0000-\u001f\u007f]/u.test(value) ||
      value.includes("\\")
    )
      return false;
    try {
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        !!url.hostname &&
        !value.includes("?") &&
        !value.includes("#") &&
        url.pathname === "/"
      );
    } catch {
      return false;
    }
  },
  { message: "Expected an HTTP(S) proxy origin" },
);
// The format annotation precedes checks so it survives into generated JSON Schema.
export const proxyUrlSchema = Schema.String.annotate({ format: "http-proxy-url" }).check(
  Schema.isMinLength(1),
  proxyOriginCheck,
);

const declarationProperties = {
  sources: Schema.optionalKey(Schema.Record(Schema.String, sourceBindingSchema)),
  collections: Schema.optionalKey(Schema.Record(Schema.String, collectionSchema)),
};
const hostProperties = {
  $schema: Schema.optionalKey(Schema.Literal(schemaId)),
  agents: Schema.optionalKey(Schema.Struct({ opencode: Schema.Literal("managed") })),
  configSources: Schema.optionalKey(Schema.Record(Schema.String, sourceBindingSchema)),
  ...declarationProperties,
  use: Schema.optionalKey(Schema.Array(Schema.String)),
};
export const reusableConfigSchema = Schema.Struct(declarationProperties);
export const projectConfigSchema = Schema.Struct(hostProperties);
export const userConfigSchema = Schema.Struct({
  ...hostProperties,
  network: Schema.optionalKey(Schema.Struct({ proxy: Schema.optionalKey(proxyUrlSchema) })),
});
export const configSchemaFor = (scope: "global" | "project" | "local" | "reusable") =>
  scope === "global"
    ? userConfigSchema
    : scope === "reusable"
      ? reusableConfigSchema
      : projectConfigSchema;
export type ConfigDocument = typeof userConfigSchema.Type;
export type ReusableConfigDocument = typeof reusableConfigSchema.Type;

// Disclosure settings document: shares neither keys nor semantics with the host configuration; `use` stays a plain string array in the host file.
export const discloseLevelSchema = Schema.Literals(["description", "body"]);
export const collectionDisclosureSettingsSchema = Schema.Struct({
  disclose: Schema.optionalKey(discloseLevelSchema),
  description: Schema.optionalKey(Schema.String),
});
export const skillDisclosureSettingsSchema = Schema.Struct({
  source: Schema.String,
  path: Schema.String,
  disclose: Schema.optionalKey(discloseLevelSchema),
  description: Schema.optionalKey(Schema.String),
});
export const agentConfigSchema = Schema.Struct({
  collections: Schema.optionalKey(Schema.Record(Schema.String, collectionDisclosureSettingsSchema)),
  skills: Schema.optionalKey(Schema.Record(Schema.String, skillDisclosureSettingsSchema)),
});
export type AgentConfigDocument = typeof agentConfigSchema.Type;

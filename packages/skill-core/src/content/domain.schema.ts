import { Schema } from "effect";
import { skillAddressSchema } from "../source/schema";
import { skillProvenanceSchema } from "../source/domain.schema";
import { nameSegmentSchema } from "../collection/schema";

export const skillMetadataSchema = Schema.Struct({
  name: Schema.Trim.check(
    Schema.isMinLength(1, { message: "SKILL.md name must be a non-empty string" }),
  ).pipe(Schema.decodeTo(nameSegmentSchema)),
  description: Schema.Trim.check(
    Schema.isMinLength(1, { message: "SKILL.md description must be a non-empty string" }),
  ),
});

export const resourcePathSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.makeFilter(
    (value) =>
      !value.includes("\\") &&
      !value.includes("\0") &&
      !value.startsWith("/") &&
      !value.split("/").some((part) => !part || part === "." || part === ".."),
    { message: "Invalid resource path" },
  ),
);
export const loadSkillRequestSchema = Schema.Struct({ selector: Schema.String });
export const readResourceRequestSchema = Schema.Struct({
  ...loadSkillRequestSchema.fields,
  path: resourcePathSchema,
});
export const downloadResourceRequestSchema = Schema.Struct({
  ...readResourceRequestSchema.fields,
  output: Schema.String,
  force: Schema.Boolean,
});
export const runSkillRequestSchema = Schema.Struct({
  ...loadSkillRequestSchema.fields,
  argv: Schema.TupleWithRest(Schema.Tuple([Schema.String]), [Schema.String]),
});
export const loadedSkillSchema = Schema.Struct({
  ...loadSkillRequestSchema.fields,
  ...skillMetadataSchema.fields,
  path: Schema.Literal("SKILL.md"),
  text: Schema.String,
  provenance: skillProvenanceSchema,
});
export const resourceDescriptorSchema = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["file", "symlink", "gitlink", "directory"]),
  size: Schema.optionalKey(Schema.Number),
  executable: Schema.optionalKey(Schema.Boolean),
  gitlinkCommit: Schema.optionalKey(Schema.String),
});
export const readResourceResultSchema = Schema.Struct({
  ...readResourceRequestSchema.fields,
  text: Schema.String,
  provenance: skillProvenanceSchema,
});
export const downloadResourceResultSchema = Schema.Struct({
  ...readResourceRequestSchema.fields,
  output: Schema.String,
  bytesWritten: Schema.Number,
  provenance: skillProvenanceSchema,
});
export const runSkillResultSchema = Schema.Struct({
  ...loadSkillRequestSchema.fields,
  exitCode: Schema.NullOr(Schema.Number),
  signal: Schema.NullOr(Schema.String),
  cancelled: Schema.Boolean,
});
export const loadedInstalledSkillSchema = Schema.Struct({
  ...skillMetadataSchema.fields,
  address: skillAddressSchema,
  rawText: Schema.String,
  markdownText: Schema.String,
});
export const installedResourceResultSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("text"),
    path: Schema.String,
    text: Schema.String,
    format: Schema.Literals(["markdown", "text"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("not-text"),
    path: Schema.String,
    reason: Schema.Literals(["binary", "too-large", "unsupported"]),
    metadata: resourceDescriptorSchema,
  }),
]);

export type LoadSkillRequest = typeof loadSkillRequestSchema.Type;
export type ReadResourceRequest = typeof readResourceRequestSchema.Type;
export type DownloadResourceRequest = typeof downloadResourceRequestSchema.Type;
export type RunSkillRequest = typeof runSkillRequestSchema.Type;
export type LoadedSkill = typeof loadedSkillSchema.Type;
export type ResourceDescriptor = typeof resourceDescriptorSchema.Type;
export type ReadResourceResult = typeof readResourceResultSchema.Type;
export type DownloadResourceResult = typeof downloadResourceResultSchema.Type;
export type RunSkillResult = typeof runSkillResultSchema.Type;
export type LoadedInstalledSkill = typeof loadedInstalledSkillSchema.Type;
export type InstalledResourceResult = typeof installedResourceResultSchema.Type;

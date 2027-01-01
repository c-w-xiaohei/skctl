import { Schema } from "effect";
import { resolvedMemberSchema } from "./domain.schema";

export class ReferenceNotFound extends Schema.TaggedError<ReferenceNotFound>()(
  "REFERENCE_NOT_FOUND",
  { message: Schema.String },
) {}

/**
 * Structured graph-resolution evidence replacing the legacy
 * `CollectionResolutionError.details` carrier. Memory-only: previews read it
 * to build impact blockers; it never enters review files or host projections.
 * Defined here (importing only `collection/domain.schema.ts`) so that
 * `config/errors.ts` can consume it without ever creating a
 * `config/errors` ↔ `graph` runtime import cycle. `ConfigConflict` carries the
 * whole union — only link cycles attach the `"cycle"` member — while
 * `EXPOSURE_CONFLICT` carries just the member-conflict member below.
 */
const linkCycleDetailSchema = Schema.Struct({
  kind: Schema.Literal("cycle"),
  collections: Schema.Array(Schema.String),
});
export const exposureConflictDetailSchema = Schema.Struct({
  kind: Schema.Literal("conflict"),
  name: Schema.String,
  existing: resolvedMemberSchema,
  proposed: resolvedMemberSchema,
});
export type ExposureConflictDetail = typeof exposureConflictDetailSchema.Type;
export const collectionResolutionDetailSchema = Schema.Union([
  linkCycleDetailSchema,
  exposureConflictDetailSchema,
]);
export type CollectionResolutionDetail = typeof collectionResolutionDetailSchema.Type;

export class ExposureConflict extends Schema.TaggedError<ExposureConflict>()("EXPOSURE_CONFLICT", {
  message: Schema.String,
  resolution: Schema.optionalKey(exposureConflictDetailSchema),
}) {}

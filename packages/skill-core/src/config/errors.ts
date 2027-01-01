import { Schema } from "effect";
import { diagnosticSchema } from "../shared";
// OWNER: collection batch — collection/errors.ts is delivered by C2-management.
// The detail schema lives there (importing only collection/domain.schema), so
// this import direction never creates a config/errors ↔ graph runtime cycle.
import { collectionResolutionDetailSchema } from "../collection/errors";

/**
 * Config/workspace domain errors. One tag has exactly one owning definition;
 * other domains import these classes instead of redefining the same tag.
 * `diagnostics` mirrors the legacy SkctlError payload: populated only where
 * the failure is produced, consumed by management updates and the TUI.
 */

export class ProjectNotFound extends Schema.TaggedError<ProjectNotFound>()("PROJECT_NOT_FOUND", {
  message: Schema.String,
}) {}

export class ConfigSymlink extends Schema.TaggedError<ConfigSymlink>()("CONFIG_SYMLINK", {
  message: Schema.String,
}) {}

export class ConfigInvalid extends Schema.TaggedError<ConfigInvalid>()("CONFIG_INVALID", {
  message: Schema.String,
  diagnostics: Schema.optionalKey(Schema.Array(diagnosticSchema)),
}) {}

export class ConfigConflict extends Schema.TaggedError<ConfigConflict>()("CONFIG_CONFLICT", {
  message: Schema.String,
  diagnostics: Schema.optionalKey(Schema.Array(diagnosticSchema)),
  /**
   * Structured graph-resolution evidence. Only the link-cycle failure of
   * `resolveCollections` attaches it here (`kind: "cycle"`); plain declaration
   * conflicts carry no resolution. Memory-only: it never enters review files
   * or host projections, previews read it to build impact blockers.
   */
  resolution: Schema.optionalKey(collectionResolutionDetailSchema),
}) {}

export class InvalidUtf8 extends Schema.TaggedError<InvalidUtf8>()("INVALID_UTF8", {
  message: Schema.String,
}) {}

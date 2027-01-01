import { Schema } from "effect";

/**
 * Content domain errors owned by the read batch. One tag has exactly one
 * owning definition; other domains import these classes.
 *
 * `RESOURCE_NOT_FOUND` is NOT defined here: the source batch owns it in
 * `source/errors.ts` and the root re-export serves the CLI. `INVALID_UTF8`
 * is owned by `config/errors.ts` (workspace batch); `TEXT_TOO_LARGE`,
 * `INVALID_ARGUMENT` and `CLEANUP_FAILED` live in the root `errors.ts`.
 * `WRITE_FAILED`/`DESTINATION_EXISTS` belong to `storage/errors.ts`.
 */
export class InvalidResourcePath extends Schema.TaggedError<InvalidResourcePath>()(
  "INVALID_RESOURCE_PATH",
  { message: Schema.String },
) {}

export class UnsupportedEntry extends Schema.TaggedError<UnsupportedEntry>()("UNSUPPORTED_ENTRY", {
  message: Schema.String,
}) {}

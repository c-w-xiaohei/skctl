import { Schema } from "effect";

/** Source, revision and provider errors. Tags keep the original error codes. */
export class SourceNotFound extends Schema.TaggedError<SourceNotFound>()("SOURCE_NOT_FOUND", {
  message: Schema.String,
}) {}

export class DuplicateSkillName extends Schema.TaggedError<DuplicateSkillName>()(
  "DUPLICATE_SKILL_NAME",
  { message: Schema.String },
) {}

export class ResourceNotFound extends Schema.TaggedError<ResourceNotFound>()("RESOURCE_NOT_FOUND", {
  message: Schema.String,
}) {}

export class PinnedCommitUnavailable extends Schema.TaggedError<PinnedCommitUnavailable>()(
  "PINNED_COMMIT_UNAVAILABLE",
  { message: Schema.String },
) {}

export class ProviderAuthFailed extends Schema.TaggedError<ProviderAuthFailed>()(
  "PROVIDER_AUTH_FAILED",
  { message: Schema.String },
) {}

export class ProviderUnavailable extends Schema.TaggedError<ProviderUnavailable>()(
  "PROVIDER_UNAVAILABLE",
  { message: Schema.String },
) {}

export class ProviderTimeout extends Schema.TaggedError<ProviderTimeout>()("PROVIDER_TIMEOUT", {
  message: Schema.String,
}) {}

export class ProviderIntegrityFailed extends Schema.TaggedError<ProviderIntegrityFailed>()(
  "PROVIDER_INTEGRITY_FAILED",
  { message: Schema.String },
) {}

/**
 * Internal control error: only an explicit provider-availability failure
 * authorizes a Git fallback. Never leaves the transfer acquisition boundary;
 * the public PROVIDER_UNAVAILABLE error does not authorize a fallback.
 */
export class GitHubUnavailable extends Schema.TaggedError<GitHubUnavailable>()(
  "GITHUB_PROVIDER_UNAVAILABLE",
  { message: Schema.String },
) {}

export type ProviderError =
  | PinnedCommitUnavailable
  | ProviderAuthFailed
  | ProviderUnavailable
  | ProviderTimeout
  | ProviderIntegrityFailed;

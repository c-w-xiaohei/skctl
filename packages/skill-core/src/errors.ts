import { Cause, Effect, Exit, Result, Schema } from "effect";
import type { Diagnostic } from "./shared";

export class InvalidArgument extends Schema.TaggedError<InvalidArgument>()("INVALID_ARGUMENT", {
  message: Schema.String,
}) {}

export class TextTooLarge extends Schema.TaggedError<TextTooLarge>()("TEXT_TOO_LARGE", {
  message: Schema.String,
  byteLength: Schema.optionalKey(Schema.Natural),
}) {}

export class CleanupFailed extends Schema.TaggedError<CleanupFailed>()("CLEANUP_FAILED", {
  message: Schema.String,
}) {}

/**
 * A cleanup failure promoted to a defect is still the same cleanup fact: scan
 * both typed failures and defects, and only those defects that are exactly a
 * CleanupFailed instance. Every other defect stays an internal error.
 */
export function findCleanupFailure<E>(cause: Cause.Cause<E>): CleanupFailed | undefined {
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason) && reason.error instanceof CleanupFailed) return reason.error;
    if (Cause.isDieReason(reason) && reason.defect instanceof CleanupFailed) return reason.defect;
  }
  return undefined;
}

/**
 * Re-raise a cleanup failure past an uninterruptible cleanup region. A pending
 * interruption re-delivered at the first interruptible boundary replaces typed
 * failures in flight, so the failure crosses that boundary as a defect of the
 * same instance; without a pending interruption the original typed failure is
 * preserved exactly. The interruption itself is not swallowed: it still owns
 * the exit wherever no cleanup failure was produced.
 */
export const raiseCleanup: (cleanup: CleanupFailed) => Effect.Effect<never, CleanupFailed> =
  Effect.fnUntraced(function* (cleanup: CleanupFailed) {
    const probe = yield* Effect.exit(Effect.interruptible(Effect.void));
    if (Exit.isFailure(probe)) return yield* Effect.die(cleanup);
    return yield* cleanup;
  });

/** Host projection constraint. Each operation retains its own concrete failures. */
export interface CoreDomainError {
  readonly _tag: Uppercase<string>;
  readonly message: string;
  readonly diagnostics?: readonly Diagnostic[];
}

/** Domain messages must already be safe to display. Never render a defect or stringify a Cause. */
export function publicFailure<E extends CoreDomainError>(
  cause: Cause.Cause<E>,
): {
  readonly code: E["_tag"] | "CANCELLED" | "INTERNAL";
  readonly message: string;
} {
  // A release failure can follow the original failure and an interrupt in the
  // same Cause, as a typed failure or as a defect promoted past interruption.
  const cleanup = findCleanupFailure(cause);
  if (cleanup) return { code: cleanup._tag, message: cleanup.message };
  if (Cause.hasInterruptsOnly(cause)) return { code: "CANCELLED", message: "Operation cancelled" };
  const failure = Cause.findError(cause);
  if (Cause.hasDies(cause) || Result.isFailure(failure))
    return { code: "INTERNAL", message: "Internal error" };
  return { code: failure.success._tag, message: failure.success.message };
}

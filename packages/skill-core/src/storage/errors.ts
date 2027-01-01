import { Schema } from "effect";
import { getSystemErrorMap } from "node:util";

export class LockTimeout extends Schema.TaggedError<LockTimeout>()("LOCK_TIMEOUT", {
  message: Schema.String,
}) {}

export class LockLost extends Schema.TaggedError<LockLost>()("LOCK_LOST", {
  message: Schema.String,
}) {}

export class WriteFailed extends Schema.TaggedError<WriteFailed>()("WRITE_FAILED", {
  message: Schema.String,
}) {}

export class ReadFailed extends Schema.TaggedError<ReadFailed>()("READ_FAILED", {
  message: Schema.String,
}) {}

/**
 * The only safe rendering of a syscall failure: the numeric errno resolves
 * through the platform's own error map into `EACCES: permission denied`.
 * The original exception message and stack never cross the boundary, and an
 * error without a numeric errno contributes no reason at all.
 */
export const describeErrno = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null || !("errno" in error)) return undefined;
  const errno = (error as { errno?: unknown }).errno;
  if (typeof errno !== "number" || !Number.isFinite(errno)) return undefined;
  const entry = getSystemErrorMap().get(errno);
  if (!entry) return undefined;
  const [code, description] = entry;
  return `${code}: ${description}`;
};

/**
 * tryPromise catch callbacks for user-visible filesystem failures. The
 * workspace-owned path is the only interpolation; the errno pair is appended
 * exactly as the platform names it.
 */
export const writeFailed = (target: string, label = "file") => {
  return (error: unknown) =>
    new WriteFailed({
      message: `Failed to write ${label}: ${target}${suffix(error)}`,
    });
};

export const readFailed = (target: string) => {
  return (error: unknown) =>
    new ReadFailed({
      message: `Failed to read file: ${target}${suffix(error)}`,
    });
};

const suffix = (error: unknown) => {
  const reason = describeErrno(error);
  return reason ? ` (${reason})` : "";
};

export class DestinationExists extends Schema.TaggedError<DestinationExists>()(
  "DESTINATION_EXISTS",
  {
    message: Schema.String,
  },
) {}

export class TransactionConflict extends Schema.TaggedError<TransactionConflict>()(
  "TRANSACTION_CONFLICT",
  {
    message: Schema.String,
    // Present only on readSet-validation conflicts, so callers discriminate by the field alone — never by message text.
    inputPath: Schema.optionalKey(Schema.String),
  },
) {}

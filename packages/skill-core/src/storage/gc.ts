import { Effect } from "effect";
import type { OperationResult } from "../shared";
import { ConfigInvalid, ConfigSymlink } from "../config/errors";
import { LockLost, LockTimeout, ReadFailed, TransactionConflict, WriteFailed } from "./errors";
import { State } from "./state";

/**
 * Public garbage collection. Cancellation is fiber interruption; there is no
 * pre-cancelled business branch. The coordinator owns lock, tombstone and use
 * record semantics. An unreadable record or directory is a typed read failure
 * that abandons the round before anything is collected, never a skip.
 */
export const gc = Effect.fnUntraced(function* (): Effect.fn.Return<
  OperationResult<void>,
  | LockTimeout
  | LockLost
  | WriteFailed
  | ReadFailed
  | TransactionConflict
  | ConfigInvalid
  | ConfigSymlink,
  State
> {
  const state = yield* State;
  yield* state.gc();
  return { value: undefined, diagnostics: [] };
});

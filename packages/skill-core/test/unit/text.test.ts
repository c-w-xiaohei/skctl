import { expect, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";

import { decodeStrictText } from "../../src/content/text";

/** The decoded value or the first typed failure's tag, run at the unit boundary. */
const syncExit = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSyncExit(effect);
const failureTag = <A, E>(exit: Exit.Exit<A, E>): string | undefined =>
  Exit.isFailure(exit)
    ? (Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as { _tag?: string } | undefined)
        ?._tag
    : undefined;

test("decodes UTF-8 strictly at the exact one MiB boundary", () => {
  expect(Effect.runSync(decodeStrictText(new Uint8Array(1_048_576).fill(65)))).toHaveLength(
    1_048_576,
  );
  expect(failureTag(syncExit(decodeStrictText(new Uint8Array(1_048_577))))).toBe("TEXT_TOO_LARGE");
  expect(failureTag(syncExit(decodeStrictText(new Uint8Array([0xc3, 0x28]))))).toBe("INVALID_UTF8");
});

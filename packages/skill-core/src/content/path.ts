import { Effect, Schema } from "effect";
import { InvalidResourcePath } from "./errors";
import { resourcePathSchema } from "./domain.schema";

/**
 * Pure validation exposed as a lazy Effect so resource-path errors stay in the
 * typed channel inside Effect compositions. `Schema.is` uses default options
 * and checks the decoding side, matching the legacy guard exactly.
 */
export const parseResourcePath = (value: string): Effect.Effect<string, InvalidResourcePath> =>
  Schema.is(resourcePathSchema)(value)
    ? Effect.succeed(value)
    : Effect.fail(new InvalidResourcePath({ message: "Invalid resource path" }));

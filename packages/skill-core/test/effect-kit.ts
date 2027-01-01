import { Cause, Effect, Exit, Layer, Option } from "effect";
import { coreLayer } from "../src/index";
import type { CoreEnvironment } from "../src/runtime/environment";
import { publicFailure } from "../src/errors";

/**
 * Everything the definitive root layer provides. An operation needing any
 * subset of these services is assignable here through effect covariance, so
 * the helpers below need no cast and no bespoke layer construction.
 */
export type CoreProvided = Layer.Success<ReturnType<typeof coreLayer>>;

/** Runs one operation against the host environment through the root coreLayer.
 *  `uninterruptible` starts the fiber the way a mutation boundary must: interruption
 *  is then delivered only inside the operation's own interruptible regions. */
export const runExit = <A, E>(
  effect: Effect.Effect<A, E, CoreProvided>,
  env: CoreEnvironment,
  signal?: AbortSignal,
  uninterruptible?: boolean,
) => Effect.runPromiseExit(Effect.provide(effect, coreLayer(env)), { signal, uninterruptible });

/** Success-expecting variant: throws with the pretty cause on any failure. */
export const run = async <A, E>(
  effect: Effect.Effect<A, E, CoreProvided>,
  env: CoreEnvironment,
): Promise<A> => {
  const exit = await runExit(effect, env);
  if (Exit.isFailure(exit)) throw new Error(`Expected success, got ${Cause.pretty(exit.cause)}`);
  return exit.value;
};

/** Projects a failed exit exactly like the host boundary does. */
export const failure = <
  A,
  E extends { readonly _tag: Uppercase<string>; readonly message: string },
>(
  exit: Exit.Exit<A, E>,
): { readonly code: E["_tag"] | "CANCELLED" | "INTERNAL"; readonly message: string } => {
  if (!Exit.isFailure(exit)) throw new Error("Expected failure, got success");
  return publicFailure(exit.cause);
};

/** First typed failure value, for assertions on diagnostics payloads. */
export const failureValue = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (!Exit.isFailure(exit)) throw new Error("Expected failure, got success");
  const found = Cause.findErrorOption(exit.cause);
  if (Option.isNone(found))
    throw new Error(`Expected a typed failure, got ${Cause.pretty(exit.cause)}`);
  return found.value;
};

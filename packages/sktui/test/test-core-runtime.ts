import { onTestFinished } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { Effect, ManagedRuntime } from "effect";
import { coreLayer, type CoreEnvironment } from "@skctl/core";
import { makeCoreBoundary, withTuiCore } from "../src/core-runtime";
import type { TuiCore } from "../src/session";

type Host = Parameters<Parameters<typeof withTuiCore>[1]>[0] & {
  readonly environment: CoreEnvironment;
};
const active = new AsyncLocalStorage<Host>();

export function withTestCore(directory: string, runTest: () => Promise<void>) {
  const environment = { cwd: directory, project: directory };
  return withTuiCore(environment, async (host) => {
    // Build the lazy layer before a test starts observing synchronous request/abort ordering.
    await host.boundary.runCore(Effect.void);
    await active.run({ ...host, environment }, runTest);
  });
}

/** Spread these props into App so its schedule save joins the test's shutdown. */
export function testCoreRuntime(environment?: CoreEnvironment): Host {
  const host = active.getStore();
  if (!host) throw new Error("TUI tests require test-renderer-preload.ts");
  if (!environment || environment === host.environment) return host;

  // An integration fixture selects its own project and state directory inside the test.
  const runtime = ManagedRuntime.make(coreLayer(environment));
  onTestFinished(() => runtime.dispose());
  return { ...host, environment, boundary: makeCoreBoundary(runtime) };
}

export function testCoreBoundary(environment?: CoreEnvironment) {
  return testCoreRuntime(environment).boundary;
}

/** One control per actual evaluation. The signal belongs to Effect's interruptible
 *  wait. The mock always answers an abort with the interruption itself: reads see
 *  the same cancellation the host boundary would deliver, and a write left pending
 *  when the runtime is disposed can still terminate instead of hanging the join. */
export function pendingOperation<K extends keyof TuiCore>() {
  type Request = ReturnType<TuiCore[K]>;
  type A = Effect.Success<Request>;
  type E = Effect.Error<Request>;
  const calls: {
    readonly signal: AbortSignal;
    resolve(value: A): void;
    reject(error: E): void;
  }[] = [];
  const effect = Effect.callback<A, E>((resume, signal) => {
    const entry = {
      signal,
      resolve: (value: A) => resume(Effect.succeed(value)),
      reject: (error: E) => resume(Effect.fail(error)),
    };
    calls.push(entry);
    const interrupted = () => resume(Effect.interrupt);
    signal.addEventListener("abort", interrupted, { once: true });
    if (signal.aborted) interrupted();
  });
  return { calls, effect };
}

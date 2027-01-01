import { onTestFinished } from "bun:test";
import { createComputed, createRoot, untrack } from "solid-js";
import { createReaderOwner, type ReaderAddress } from "../src/reader/state";
import type { ReaderState } from "../src/types";
import { pendingOperation, testCoreBoundary } from "./test-core-runtime";

export const deferred = <T>() => Promise.withResolvers<T>();
export const installedContent = (address: ReaderAddress, text: string) => ({
  address,
  name: address.path,
  description: address.path,
  markdownText: text,
  rawText: text,
});
export function pendingReader(onAcceptedFailure?: () => void) {
  const load = pendingOperation<"loadInstalledSkill">();
  const list = pendingOperation<"listInstalledResources">();
  const read = pendingOperation<"readInstalledResource">();
  const owner = createReaderOwner(
    {
      loadInstalledSkill: () => load.effect,
      listInstalledResources: () => list.effect,
      readInstalledResource: () => read.effect,
    },
    testCoreBoundary(),
    onAcceptedFailure,
  );
  onTestFinished(owner.dispose);
  return { owner, loads: load.calls, lists: list.calls, reads: read.calls };
}
/** Observe the production signal, not a duplicate event dispatcher or test store. */
export function observeReader(
  owner: ReturnType<typeof createReaderOwner>,
  onWrite?: (value: ReaderState) => void,
) {
  const values: ReaderState[] = [];
  const dispose = createRoot((dispose) => {
    createComputed(() => {
      const value = owner.current();
      if (value) values.push(value);
    });
    if (onWrite)
      createComputed(() => {
        const value = owner.current();
        if (value) untrack(() => onWrite(value));
      });
    return dispose;
  });
  onTestFinished(dispose);
  return { values, dispose };
}

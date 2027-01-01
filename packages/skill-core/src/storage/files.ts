import { Effect } from "effect";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { ConfigInvalid, ConfigSymlink } from "../config/errors";
import { readFailed, writeFailed } from "./errors";

/**
 * Expected filesystem failures (EACCES, ENOSPC, EROFS and other errno results)
 * are typed `WriteFailed`/`ReadFailed` carrying the workspace-owned path and
 * the platform errno pair; the original errno text never crosses the boundary.
 */

// These filesystem mutations have no cancellation protocol. A stage or lock
// finalizer must wait for the native operation, including descriptor close.
const writePromise = <T>(target: string, evaluate: () => Promise<T>) =>
  Effect.uninterruptible(Effect.tryPromise({ try: evaluate, catch: writeFailed(target) }));

export const assertPath = Effect.fnUntraced(function* (
  path: string,
  kind: "file" | "directory",
  optional = false,
) {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  const parts = relative(current, absolute).split(sep).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    const stat = yield* Effect.tryPromise({
      try: () =>
        lstat(current).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        }),
      catch: readFailed(current),
    });
    if (!stat) {
      if (optional) return;
      return yield* new ConfigInvalid({ message: `Required ${kind} is missing: ${absolute}` });
    }
    const file = index === parts.length - 1 && kind === "file";
    if (stat.isSymbolicLink() || (file ? !stat.isFile() : !stat.isDirectory()))
      return yield* new ConfigSymlink({ message: `Unsafe path: ${current}` });
  }
});

export const ensureDirectory = Effect.fnUntraced(function* (path: string) {
  yield* assertPath(path, "directory", true);
  yield* writePromise(path, () => mkdir(path, { recursive: true, mode: 0o700 }));
  yield* assertPath(path, "directory");
});

export function within(root: string, path: string) {
  const value = relative(resolve(root), resolve(path));
  return value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

export const readOptional = Effect.fnUntraced(function* (path: string) {
  return yield* Effect.tryPromise({
    try: () =>
      readFile(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }),
    catch: readFailed(path),
  });
});

/** ENOENT alone is absence; a missing intermediate directory (ENOTDIR) is a real failure. */
export const statOptional = Effect.fnUntraced(function* (path: string) {
  return yield* Effect.tryPromise({
    try: () =>
      lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }),
    catch: readFailed(path),
  });
});

/** ENOENT and ENOTDIR are both absence: a non-directory path component means the target cannot exist at all. */
export const statLenient = Effect.fnUntraced(function* (path: string) {
  return yield* Effect.tryPromise({
    try: () =>
      lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      }),
    catch: readFailed(path),
  });
});

/** Durability requires a file descriptor fsync; the platform FileSystem does not expose one. */
export const writeSynced = Effect.fnUntraced(function* (
  path: string,
  bytes: string | Uint8Array,
  exclusive = false,
) {
  yield* writePromise(path, async () => {
    const file = await open(path, exclusive ? "wx" : "w", 0o600);
    try {
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      // The successful exclusive open established ownership. A failed open
      // (in particular EEXIST) must never remove an existing owner's record.
      if (exclusive) await rm(path, { force: true });
      throw error;
    }
  });
});

export const syncDirectory = Effect.fnUntraced(function* (path: string) {
  if (process.platform === "win32") return;
  yield* writePromise(path, async () => {
    const directory = await open(path, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  });
});

export const writeAtomic = Effect.fnUntraced(function* (path: string, bytes: string | Uint8Array) {
  yield* ensureDirectory(dirname(path));
  yield* assertPath(path, "file", true);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  yield* Effect.acquireUseRelease(
    writeSynced(temporary, bytes, true),
    () =>
      Effect.uninterruptible(
        Effect.andThen(
          writePromise(path, () => rename(temporary, path)),
          syncDirectory(dirname(path)),
        ),
      ),
    () => Effect.promise(() => rm(temporary, { force: true })),
  );
});

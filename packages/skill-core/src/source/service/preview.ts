import { join } from "node:path";
import { Effect, Exit } from "effect";
import { FileSystem } from "effect/FileSystem";
import { decodeStrictText, textLimit } from "../../content/text";
import { ProviderIntegrityFailed } from "../errors";
import type { SourceFileChange } from "../domain.schema";
import type { RepositoryReader } from "./remote/types";
import { singleFailure } from "./remote/network";
import { skillTree, listFiles, requiredBlob } from "./skills";

interface File {
  readonly oid: string;
  readonly executable: boolean;
  readonly bytes?: number;
}
type FileChange = { -readonly [K in keyof SourceFileChange]: SourceFileChange[K] };

const unavailable = (
  reason: "binary" | "too-large" | "preview-limit",
): SourceFileChange["content"] => ({ kind: "unavailable", reason });

/** Lists every change, but reads text only within the per-file and aggregate budgets. */
export const previewFiles = Effect.fnUntraced(function* (
  reader: RepositoryReader,
  boundary: string | undefined,
  path: string,
  installedRoot: string,
  before: ReadonlyMap<string, File & { readonly bytes: number }>,
) {
  const fs = yield* FileSystem;
  const tree = yield* skillTree(reader, boundary, path);
  const after = new Map<string, File>();
  if (tree) {
    for (const file of yield* listFiles(reader, tree)) {
      if (!["100644", "100755"].includes(file.mode))
        return yield* new ProviderIntegrityFailed({
          message: "Preview target contains an unsafe entry",
        });
      after.set(file.path, {
        oid: file.oid,
        executable: file.mode === "100755",
        bytes: file.size,
      });
    }
  }
  const files: SourceFileChange[] = [];
  const changed = [...new Set([...before.keys(), ...after.keys()])].sort().filter((path) => {
    const old = before.get(path),
      next = after.get(path);
    return !old || !next || old.oid !== next.oid || old.executable !== next.executable;
  });
  let remaining = 4 * textLimit;
  const readContent = Effect.fnUntraced(function* (path: string) {
    const old = before.get(path),
      next = after.get(path);
    const change: FileChange = {
      path,
      status: !old ? "added" : !next ? "deleted" : "modified",
      before: old && { bytes: old.bytes, executable: old.executable },
      after: next && { bytes: next.bytes, executable: next.executable },
      content: unavailable("preview-limit"),
    };
    if ((old?.bytes ?? 0) > textLimit || (next?.bytes ?? 0) > textLimit) {
      change.content = unavailable("too-large");
      return change;
    }
    if ((old?.bytes ?? 0) + (next?.bytes ?? 0) > remaining) return change;
    let newBytes: Uint8Array = new Uint8Array();
    if (next) {
      const limited = yield* Effect.exit(
        reader.blobs([next.oid], Math.min(textLimit, remaining - (old?.bytes ?? 0))),
      );
      if (Exit.isFailure(limited)) {
        const error = singleFailure(limited.cause);
        if (error?._tag !== "TEXT_TOO_LARGE" || error.byteLength === undefined)
          return yield* Effect.failCause(limited.cause);
        change.after = { bytes: error.byteLength, executable: next.executable };
        if (error.byteLength > textLimit) change.content = unavailable("too-large");
        return change;
      }
      newBytes = yield* requiredBlob(limited.value, next.oid);
      change.after = { bytes: newBytes.length, executable: next.executable };
    }
    const oldBytes = old
      ? yield* fs.readFile(join(installedRoot, path)).pipe(
          Effect.mapError(
            () => new ProviderIntegrityFailed({ message: "Installed file cannot be read" }),
          ),
          Effect.uninterruptible,
        )
      : new Uint8Array();
    if (oldBytes.length + newBytes.length > remaining) return change;
    remaining -= oldBytes.length + newBytes.length;
    if (oldBytes.includes(0) || newBytes.includes(0)) {
      change.content = unavailable("binary");
      return change;
    }
    change.content = yield* Effect.gen(function* () {
      return {
        kind: "text" as const,
        before: yield* decodeStrictText(oldBytes),
        after: yield* decodeStrictText(newBytes),
      };
    }).pipe(Effect.catchTag("INVALID_UTF8", () => Effect.succeed(unavailable("binary"))));
    return change;
  });
  for (let index = 0; index < changed.length;) {
    const batch = [];
    let planned = remaining;
    do {
      const path = changed[index]!;
      const next = after.get(path);
      const cost = (before.get(path)?.bytes ?? 0) + (next ? (next.bytes ?? textLimit) : 0);
      if (cost > planned && batch.length) break;
      batch.push(Effect.exit(readContent(path)));
      planned -= Math.min(planned, cost);
      index++;
    } while (index < changed.length);
    // Drain the entire batch, then propagate the first failure with its full cause.
    const results = yield* Effect.all(batch, { concurrency: "unbounded" });
    for (const result of results) {
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      files.push(result.value);
    }
  }
  return { removed: !tree, files };
});

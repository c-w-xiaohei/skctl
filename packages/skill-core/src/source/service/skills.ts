import { Effect, Result } from "effect";
import { InvalidArgument, TextTooLarge } from "../../errors";
import { decodeStrictText, parseSkillMetadata } from "../../content/text";
import { parseResourcePath } from "../../content/path";
import type { InvalidResourcePath } from "../../content/errors";
import type { Diagnostic } from "../../shared";
import type { DiscoveredSkillCandidate } from "../domain.schema";
import { ProviderIntegrityFailed } from "../errors";
import type { RepositoryReader, RevisionError } from "./remote/types";
import type { TreeEntry } from "isomorphic-git";

export const joinSourcePath = (...parts: readonly string[]) => parts.filter(Boolean).join("/");

/** Invalid member paths are caller errors; the resource-path detail stays internal. */
export const validateSkillPaths = Effect.fnUntraced(function* (paths: readonly string[]) {
  if (new Set(paths).size !== paths.length)
    return yield* new InvalidArgument({ message: "Skill paths must be unique" });
  for (const path of paths) {
    if (!path) continue;
    yield* parseResourcePath(path).pipe(
      Effect.mapError(() => new InvalidArgument({ message: "Invalid Skill path" })),
    );
  }
});

export const skillMetadata = (bytes: Uint8Array) =>
  Effect.flatMap(decodeStrictText(bytes), parseSkillMetadata);

export const requiredBlob = (blobs: ReadonlyMap<string, Uint8Array>, oid: string) => {
  const bytes = blobs.get(oid);
  return bytes
    ? Effect.succeed(bytes)
    : Effect.fail(new ProviderIntegrityFailed({ message: "Missing blob object" }));
};

/** Only metadata failures become discovery warnings. Reading the marker must succeed. */
export const collectCandidate = Effect.fnUntraced(function* (
  candidates: DiscoveredSkillCandidate[],
  diagnostics: Diagnostic[],
  path: string,
  file: string,
  bytes: Uint8Array,
) {
  const parsed = yield* Effect.result(skillMetadata(bytes));
  if (Result.isSuccess(parsed)) candidates.push({ path, ...parsed.success });
  else
    diagnostics.push({
      code: "SKILL_FRONTMATTER_INVALID",
      severity: "warning",
      message: parsed.failure.message,
      location: { file },
    });
});

export interface FileEntry extends TreeEntry {
  readonly size?: number;
}

export const sourceTree = Effect.fnUntraced(function* (reader: RepositoryReader, root: string) {
  if (root) yield* parseResourcePath(root);
  let tree = reader.version.tree;
  for (const part of root.split("/").filter(Boolean)) {
    const entry = (yield* reader.readTree(tree)).find((item) => item.path === part);
    if (!entry || entry.type !== "tree") return undefined;
    tree = entry.oid;
  }
  return tree;
});

const isMarker = (entry: TreeEntry) =>
  entry.path === "SKILL.md" && (entry.mode === "100644" || entry.mode === "100755");

/** Only an ordinary SKILL.md at the exact unshadowed Root yields a tree. */
export const skillTree = Effect.fnUntraced(function* (
  reader: RepositoryReader,
  boundary: string | undefined,
  path: string,
) {
  if (path) yield* parseResourcePath(path);
  if (!boundary) return undefined;
  let tree = boundary;
  for (const part of path.split("/").filter(Boolean)) {
    const entries = yield* reader.readTree(tree);
    if (entries.some(isMarker)) return undefined;
    const next = entries.find((item) => item.path === part);
    if (!next || next.type !== "tree") return undefined;
    tree = next.oid;
  }
  return (yield* reader.readTree(tree)).some(isMarker) ? tree : undefined;
});

export const listFiles = Effect.fnUntraced(function* (
  reader: RepositoryReader,
  tree: string,
  prefix = "",
) {
  const files: FileEntry[] = [];
  const walk = Effect.fnUntraced(function* (
    id: string,
    path: string,
    depth: number,
  ): Effect.fn.Return<void, RevisionError | InvalidResourcePath> {
    if (depth > 32) return yield* new TextTooLarge({ message: "Source directory depth exceeded" });
    for (const entry of yield* reader.readTree(id)) {
      const full = joinSourcePath(path, entry.path);
      yield* parseResourcePath(full);
      if (entry.type === "tree") {
        yield* walk(entry.oid, full, depth + 1);
      } else {
        if (files.length >= 10_000)
          return yield* new TextTooLarge({ message: "Source file count exceeded" });
        files.push({ ...entry, path: full, size: reader.blobSize(entry.oid) });
      }
    }
  });
  yield* walk(tree, prefix, 0);
  return files;
});

export const candidateMarkers = Effect.fnUntraced(function* (
  reader: RepositoryReader,
  boundary: string | undefined,
) {
  const markers: { path: string; oid: string }[] = [];
  const walk = Effect.fnUntraced(function* (
    tree: string,
    path: string,
    depth: number,
  ): Effect.fn.Return<void, RevisionError> {
    if (depth > 32 || markers.length > 10_000)
      return yield* new TextTooLarge({ message: "Discovery limit exceeded" });
    const entries = yield* reader.readTree(tree);
    const marker = entries.find(isMarker);
    if (marker) {
      markers.push({ path, oid: marker.oid });
      return;
    }
    for (const entry of entries)
      if (entry.type === "tree")
        yield* walk(entry.oid, joinSourcePath(path, entry.path), depth + 1);
  });
  if (boundary) yield* walk(boundary, "", 0);
  return markers;
});

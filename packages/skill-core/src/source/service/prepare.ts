import { dirname, join } from "node:path";
import { Effect, Schema } from "effect";
import { FileSystem } from "effect/FileSystem";
import { ConfigInvalid } from "../../config/errors";
import { WriteFailed } from "../../storage/errors";
import { ProviderIntegrityFailed } from "../errors";
import { SkillNotFound } from "../../installed/errors";
import { gitTreeIdentitySchema } from "../schema";
import { skillMetadataSchema } from "../../content/domain.schema";
import type { RepositoryReader } from "./remote/types";
import { skillTree, joinSourcePath, listFiles, requiredBlob, skillMetadata } from "./skills";

const content = {
  ...skillMetadataSchema.fields,
  path: Schema.String,
  directory: Schema.String,
};
export const preparedSkillSchema = Schema.Union([
  Schema.Struct({ ...content, kind: Schema.Literal("local") }),
  Schema.Struct({
    ...content,
    kind: Schema.Literal("remote"),
    snapshotId: Schema.String,
    tree: gitTreeIdentitySchema,
    revision: Schema.String,
  }),
]);
export type PreparedSkill = Readonly<typeof preparedSkillSchema.Type>;

export const prepareRemote = Effect.fnUntraced(function* (
  reader: RepositoryReader,
  boundary: string | undefined,
  paths: readonly string[],
  stage: string,
) {
  const fs = yield* FileSystem;
  const plans = [];
  for (const [index, path] of paths.entries()) {
    const tree = yield* skillTree(reader, boundary, path);
    if (!tree) return yield* new SkillNotFound({ message: `Skill Root is unavailable: ${path}` });
    const files = yield* listFiles(reader, tree);
    if (files.some((entry) => !["100644", "100755"].includes(entry.mode)))
      return yield* new ProviderIntegrityFailed({ message: "Skill Root contains an unsafe entry" });
    plans.push({ path, tree, directory: join(stage, String(index)), files });
  }
  const bytes = yield* reader.blobs(plans.flatMap((plan) => plan.files.map((entry) => entry.oid)));
  const prepared: PreparedSkill[] = [];
  for (const plan of plans) {
    let marker: Uint8Array | undefined;
    for (const entry of plan.files) {
      const target = join(plan.directory, entry.path);
      const data = yield* requiredBlob(bytes, entry.oid);
      if (entry.path === "SKILL.md") marker = data;
      const executable = entry.mode === "100755";
      // Wait for each native write before cancellation can release the staging directory.
      yield* Effect.gen(function* () {
        yield* fs.makeDirectory(dirname(target), { recursive: true, mode: 0o700 });
        yield* fs.writeFile(target, data, { mode: executable ? 0o700 : 0o600 });
        if (executable) yield* fs.chmod(target, 0o700);
      }).pipe(
        Effect.mapError(() => new WriteFailed({ message: "Cannot stage Skill content" })),
        Effect.uninterruptible,
      );
    }
    if (!marker)
      return yield* new ProviderIntegrityFailed({
        message: "Prepared Skill marker is unavailable",
      });
    const file = joinSourcePath(plan.path, "SKILL.md");
    const parsed = yield* skillMetadata(marker).pipe(
      Effect.mapError(
        () =>
          new ConfigInvalid({
            message: `Invalid SKILL.md at ${file}`,
            diagnostics: [
              {
                code: "SOURCE_METADATA_REJECTED",
                severity: "warning",
                message: "Prepared Skill metadata is invalid.",
                location: { file },
              },
            ],
          }),
      ),
    );
    prepared.push({
      kind: "remote",
      path: plan.path,
      directory: plan.directory,
      snapshotId: crypto.randomUUID(),
      ...parsed,
      revision: reader.version.commit,
      tree: { objectFormat: "sha1", objectId: plan.tree },
    });
  }
  return prepared;
});

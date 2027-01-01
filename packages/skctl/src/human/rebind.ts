import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Command } from "commander";
import { Effect, Schema } from "effect";
import { InvalidArgument, rebindImpactSchema, sameSkillAddress } from "@skctl/core";
import { humanFailure, type CommandContext } from "../command-context";
import { formatObservation } from "./shared";

export function rebindCommand(parent: Command, context: CommandContext) {
  const { api, cwd, execute, stdout } = context;
  const rebind = parent
    .command("rebind")
    .description("Review and move an installed Skill to a different Source owner.");
  rebind
    .command("preview <source> <path> <owner>")
    .description("Preview the complete rebind impact; save --json output for apply.")
    .option("--path <path>", "Skill path at the destination Source.")
    .option("--json", "Output the complete review as JSON.")
    .action(async (source, path, owner, flags, action) => {
      const program = Effect.gen(function* () {
        const { value } = yield* api.previewRebind({
          source,
          path,
          owner,
          ownerPath: flags.path,
        });
        yield* Effect.sync(
          () =>
            void stdout.write(
              formatObservation(value, !!flags.json, [
                `source ${value.address.source}/${value.address.path}`,
                `destination ${value.owner}/${value.ownerPath}`,
                `proof ${value.proof}`,
                `allowed ${value.allowed}`,
                `scope ${value.scope}`,
                ...value.directMemberships.map(
                  (item) => `membership ${item.collection}:${item.name} ${item.owner.file}`,
                ),
                ...value.blockers.map(
                  (item) => `blocker ${item.reason}${item.owner ? ` ${item.owner.file}` : ""}`,
                ),
                `limitation ${value.limitation}`,
              ]),
            ),
        );
      });
      await execute(action, humanFailure, program);
    });
  rebind
    .command("apply <review-file>")
    .description("Apply a saved JSON rebind review after Core revalidates it.")
    .action(async (file, _flags, action) => {
      const program = Effect.gen(function* () {
        // Reading or parsing the review file is an expected input failure, not a defect.
        const review = yield* Effect.tryPromise({
          try: async () => JSON.parse(await readFile(resolve(cwd, file), "utf8")) as unknown,
          catch: () =>
            new InvalidArgument({
              message: `Cannot read a valid JSON rebind review: ${file}`,
            }),
        });
        // Tampering with extra keys is as fatal as tampering with declared ones.
        const impact = yield* Schema.decodeUnknownEffect(rebindImpactSchema, {
          onExcessProperty: "error",
        })(review).pipe(
          Effect.mapError(() => new InvalidArgument({ message: "Invalid rebind review" })),
        );
        yield* api.rebindSkill({
          source: impact.address.source,
          path: impact.address.path,
          owner: impact.owner,
          ownerPath: impact.ownerPath,
          reviewedImpact: impact,
        });
        yield* Effect.sync(() => {
          const repaired = impact.directMemberships.filter(
            (item) => !sameSkillAddress(item.before, item.after),
          ).length;
          const unchanged = sameSkillAddress(impact.address, {
            source: impact.owner,
            path: impact.ownerPath,
          });
          const result = unchanged
            ? `Skill "${impact.address.path}" remains at the same source address "${impact.address.source}"`
            : `Rebound skill "${impact.address.path}" from source "${impact.address.source}" to "${impact.owner}"`;
          stdout.write(
            `${result}; repaired ${repaired} direct memberships.\nScope: ${impact.scope}. ${impact.limitation}\n`,
          );
        });
      });
      await execute(action, humanFailure, program);
    });
  return rebind;
}

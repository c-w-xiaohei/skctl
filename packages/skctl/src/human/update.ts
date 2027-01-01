import type { Command } from "commander";
import { Effect } from "effect";
import { ProviderUnavailable } from "@skctl/core";
import { humanFailure, type CommandContext } from "../command-context";
import { formatObservation, revision } from "./shared";

export function updateCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  const update = parent
    .command("update")
    .description("Review and apply Source updates for already installed Skills.");
  update
    .command("check <source>")
    .description("Compare installed Skills with the Source's current tracked revision.")
    .option("--json")
    .action(async (source, flags, action) => {
      const program = Effect.gen(function* () {
        const { value } = yield* api.checkUpdate({ source });
        yield* Effect.sync(
          () =>
            void stdout.write(
              formatObservation(value, !!flags.json, [
                ...(value.exactRevision ? [`revision ${value.exactRevision}`] : []),
                `baseline ${value.baseline}`,
                ...(value.observedAt
                  ? [`observed ${new Date(value.observedAt).toISOString()}`]
                  : []),
                ...(value.refreshError ? [`stale ${value.refreshError}`] : []),
                `source ${value.source}`,
                `kind ${value.kind}`,
                ...(["changed", "added", "removed", "unchanged"] as const).flatMap((status) =>
                  value[status].map(
                    ({ path, name, description }) => `${status} ${path}\t${name}\t${description}`,
                  ),
                ),
              ]),
            ),
        );
        if (value.refreshError)
          return yield* new ProviderUnavailable({ message: value.refreshError });
      });
      await execute(action, humanFailure, program);
    });
  update
    .command("apply <source> <path...>")
    .description("Apply reviewed Source changes at an exact remote revision.")
    .option("--remove <path...>")
    .option("--revision <revision>", "Exact remote commit to apply.", revision)
    .option("--baseline <baseline>", "Installed baseline returned by update check.")
    .action(async (source, paths, flags, action) => {
      const program = Effect.gen(function* () {
        yield* api.updateSkills({
          source,
          paths,
          remove: flags.remove ?? [],
          exactRevision: flags.revision,
          expectedBaseline: flags.baseline,
        });
        yield* Effect.sync(() => {
          const remove = flags.remove ?? [];
          stdout.write(
            `Updated skills from source "${source}": ${paths.join(", ")}${remove.length ? `; removed: ${remove.join(", ")}` : ""}.\n`,
          );
        });
      });
      await execute(action, humanFailure, program);
    });
}

import type { Command } from "commander";
import { Effect } from "effect";
import { humanFailure, type CommandContext } from "../command-context";

export function uninstallCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  return parent
    .command("uninstall <source> <path...>")
    .description(
      "Remove installed Skill materializations while preserving their Source declarations.",
    )
    .action(async (source, paths, _flags, action) => {
      const program = Effect.gen(function* () {
        yield* api.uninstallSkills({ source, paths });
        yield* Effect.sync(
          () => void stdout.write(`Uninstalled ${paths.length} skills from source "${source}".\n`),
        );
      });
      await execute(action, humanFailure, program);
    });
}

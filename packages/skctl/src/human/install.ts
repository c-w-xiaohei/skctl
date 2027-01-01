import type { Command } from "commander";
import { Effect } from "effect";
import { humanFailure, type CommandContext } from "../command-context";
import { revision } from "./shared";

export function installCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  return parent
    .command("install <source> <path...>")
    .description(
      "Install reviewed candidate Skill Roots as machine-local content. Remote Sources require --revision with an exact 40-hex commit; install does not add a global catalog root.",
    )
    .option("--revision <revision>", "Exact 40-hex remote commit to materialize.", revision)
    .action(async (source, paths, flags, action) => {
      const exactRevision = flags.revision;
      const program = Effect.gen(function* () {
        const { value } = yield* api.installSkills({
          source,
          paths,
          exactRevision,
        });
        yield* Effect.sync(() => {
          const candidates = value.map((candidate) => candidate.path).join(", ");
          stdout.write(
            `Installed ${value.length} skills from source "${source}"${exactRevision ? ` at revision ${exactRevision}` : ""}${candidates ? `: ${candidates}` : ""}.\n`,
          );
        });
      });
      await execute(action, humanFailure, program);
    });
}

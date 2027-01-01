import { Argument, type Command } from "commander";
import { resolve } from "node:path";
import { Effect } from "effect";
import { agentFailure, type CommandContext } from "../command-context";
import { skillSelector } from "./arguments";

export function downloadCommand(parent: Command, context: CommandContext) {
  const { cwd, api, execute, stdout } = context;
  return parent
    .command("download")
    .description("Copy one resource and return its absolute output path.")
    .addArgument(new Argument("<selector>", "Skill selector").argParser(skillSelector))
    .argument("<root-relative-path>")
    .requiredOption("--output <host-path>", "Destination file")
    .option("--force", "Replace an existing regular file, never a symlink", false)
    .action(async (selector, path, flags, action) => {
      const program = Effect.gen(function* () {
        const value = yield* api.downloadResource({
          selector,
          path,
          output: resolve(cwd, flags.output),
          force: flags.force,
        });
        yield* Effect.sync(
          () => void stdout.write(`${JSON.stringify({ output: value.output })}\n`),
        );
      });
      await execute(action, agentFailure, program);
    });
}

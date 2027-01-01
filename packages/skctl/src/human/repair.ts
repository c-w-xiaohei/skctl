import type { Command } from "commander";
import { Effect } from "effect";
import { humanFailure, type CommandContext } from "../command-context";

export function repairCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  return parent
    .command("repair")
    .description("Check workspace configuration and installed Skill state for diagnostics.")
    .action(async (_flags, action) => {
      const program = Effect.gen(function* () {
        const result = yield* api.getWorkspace();
        yield* Effect.sync(
          () =>
            void stdout.write(
              `Checked workspace state${result.diagnostics.length ? ` with ${result.diagnostics.length} diagnostics` : ""}.\n`,
            ),
        );
      });
      await execute(action, humanFailure, program);
    });
}

import type { Command } from "commander";
import { Effect } from "effect";
import { humanFailure, type CommandContext } from "../command-context";

export function gcCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  return parent
    .command("gc")
    .description("Permanently delete unreferenced cache material.")
    .action(async (_flags, action) => {
      const program = Effect.gen(function* () {
        yield* api.gc();
        yield* Effect.sync(() => void stdout.write("Garbage-collected unreferenced cache data.\n"));
      });
      await execute(action, humanFailure, program);
    });
}

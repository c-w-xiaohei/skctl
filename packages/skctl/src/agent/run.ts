import { Argument, type Command } from "commander";
import { InvalidArgument } from "@skctl/core";
import { Effect } from "effect";
import { agentFailure, type CommandContext } from "../command-context";
import { skillSelector } from "./arguments";

export function runCommand(parent: Command, context: CommandContext) {
  const { api, execute } = context;
  return parent
    .command("run")
    .description(
      "Run in a temporary copy of the Skill Root, deleted after exit. Child output and exit status pass through. This is not a sandbox; commands may access the host and network.",
    )
    .addHelpText(
      "after",
      "\nExample: skctl agent run <selector> -- <command> [args...]\nWrite persistent outputs to absolute paths.\n",
    )
    .addArgument(new Argument("<selector>", "Skill selector").argParser(skillSelector))
    .argument("<argv...>", "-- followed by the command and its arguments")
    .passThroughOptions()
    .action((selector, argv: string[], _flags, action) => {
      const [separator, executable, ...args] = argv;
      const program = Effect.gen(function* () {
        if (separator !== "--" || !executable)
          return yield* new InvalidArgument({ message: "Selector and argv after -- are required" });
        return yield* api.runSkill({ selector, argv: [executable, ...args] });
      });
      return execute(action, agentFailure, program, { interactive: true });
    });
}

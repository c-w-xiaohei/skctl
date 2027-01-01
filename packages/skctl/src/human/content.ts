import type { Command } from "commander";
import { Effect } from "effect";
import { InvalidArgument } from "@skctl/core";
import { humanFailure, type CommandContext } from "../command-context";

export function contentCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  const content = parent
    .command("content")
    .description("Inspect or run installed Skills without changing catalog declarations.");
  content
    .command("load <selector>")
    .description("Load an installed Skill's SKILL.md and provenance.")
    .action(async (selector, _flags, action) => {
      const program = Effect.gen(function* () {
        const value = yield* api.loadSkill({ selector });
        yield* Effect.sync(
          () =>
            void stdout.write(
              [
                `selector ${value.selector}`,
                `name ${value.name}`,
                `description ${value.description}`,
                `path ${value.path}`,
                `source ${value.provenance.source}`,
                ...(value.provenance.revision ? [`revision ${value.provenance.revision}`] : []),
                "---",
              ].join("\n") + `\n${value.text}`,
            ),
        );
      });
      await execute(action, humanFailure, program);
    });
  content
    .command("run <selector> [argv...]")
    .description("Run a command with an installed Skill materialized as its working directory.")
    .allowUnknownOption()
    .action(async (selector, argv, _flags, action) => {
      const program = Effect.gen(function* () {
        if (!argv.length)
          return yield* new InvalidArgument({
            message: "Run command requires child argv after --",
          });
        const value = yield* api.runSkill({ selector, argv });
        yield* Effect.sync(() => {
          let outcome: string;
          if (value.cancelled) outcome = "was cancelled";
          else if (value.signal) outcome = `was terminated by signal ${value.signal}`;
          else outcome = `exited with code ${value.exitCode}`;
          stdout.write(`Skill "${value.selector}" ${outcome}.\n`);
        });
      });
      await execute(action, humanFailure, program);
    });
}

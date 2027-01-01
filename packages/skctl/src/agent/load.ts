import type { Command } from "commander";
import { Effect } from "effect";
import { agentFailure, type CommandContext } from "../command-context";
import { skillSelectors } from "./arguments";

const xml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export function loadCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  return parent
    .command("load")
    .description(
      "Load one or more Skills. A single Skill returns its exact SKILL.md; multiple Skills return XML.",
    )
    .argument("<selectors...>", "Skill selectors, not collection IDs", skillSelectors)
    .action((selectors: string[], _flags, action) => {
      const program = Effect.gen(function* () {
        const loaded = yield* Effect.forEach(selectors, (selector) => api.loadSkill({ selector }));
        if (loaded.length === 1) {
          stdout.write(loaded[0]!.text);
          return;
        }
        stdout.write(
          loaded
            .map(
              ({ selector, text }) =>
                `<skill selector="${xml(selector)}">\n${xml(text)}${text.endsWith("\n") ? "" : "\n"}</skill>\n`,
            )
            .join(""),
        );
      });
      return execute(action, agentFailure, program);
    });
}

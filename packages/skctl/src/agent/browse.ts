import { Argument, type Command } from "commander";
import { Effect } from "effect";
import { TextTooLarge } from "@skctl/core";
import { agentFailure, type CommandContext } from "../command-context";
import { renderAgentCatalog, unavailableCatalogPrompt } from "../agent-prompt";
import { collectionId } from "./arguments";

/** Shared catalog rendering pipeline: read of a Collection ID is exactly browse. */
export function catalogOutput(api: typeof import("@skctl/core"), collection: string | undefined) {
  return Effect.gen(function* () {
    const { value } = yield* api.browseCatalog({ collection });
    return value.status === "unavailable"
      ? `${unavailableCatalogPrompt}\n`
      : // Rendering is pure; its size check throws inside the same typed error channel.
        yield* Effect.try({
          try: () => renderAgentCatalog(value.scope, value.items),
          catch: (error) =>
            error instanceof TextTooLarge
              ? error
              : new TextTooLarge({ message: "Catalog prompt is too large" }),
        });
  });
}

export function browseCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  return parent
    .command("browse")
    .description(
      "Return XML: root descriptions and usage guidance, or a Collection's custom instructions and immediate entry descriptions. No repeated Collection description or member bodies.",
    )
    .addArgument(
      new Argument("[collection-id]", "Collection ID, not a Skill selector").argParser(
        collectionId,
      ),
    )
    .action(async (collection, _flags, action) => {
      const program = Effect.gen(function* () {
        const output = yield* catalogOutput(api, collection);
        yield* Effect.sync(() => void stdout.write(output));
      });
      await execute(action, agentFailure, program);
    });
}

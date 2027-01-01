import { type Command, InvalidArgumentError } from "commander";
import { Effect } from "effect";
import { agentFailure, type CommandContext } from "../command-context";
import { collectionId } from "./arguments";

function searchLimit(value: string): number {
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new InvalidArgumentError("--limit must be a positive integer");
  return limit;
}
export function searchCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  return parent
    .command("search <query>")
    .description(
      "Search Use-root members and standalone Skill entries; References are not traversed by default, --recursive follows them. truncated:true means more matches exist.",
    )
    .option("--limit <count>", "Maximum number of results", searchLimit, 10)
    .option("--in <collection-id>", "Search one reachable Collection", collectionId)
    .option("--recursive", "Follow Reference entries into reachable Collections", false)
    .action(async (query, flags, action) => {
      const program = Effect.gen(function* () {
        const { value } = yield* api.searchSkills({
          query,
          limit: flags.limit,
          collection: flags.in,
          recursive: flags.recursive || undefined,
        });
        yield* Effect.sync(
          () =>
            void stdout.write(
              `${JSON.stringify({
                results: value.results,
                ...(value.truncated ? { truncated: true } : {}),
              })}\n`,
            ),
        );
      });
      await execute(action, agentFailure, program);
    });
}

import { Argument, type Command } from "commander";
import { Effect } from "effect";
import { ResourceNotFound } from "@skctl/core";
import { agentFailure, type CommandContext } from "../command-context";
import { catalogOutput } from "./browse";

/**
 * One unified read address, three legal forms that can never be confused
 * because Collection IDs forbid colons.
 */
function parseAddress(
  value: string,
):
  | { readonly kind: "collection"; readonly id: string }
  | { readonly kind: "skill"; readonly selector: string }
  | { readonly kind: "invalid" } {
  const colons = value.match(/:/gu) ?? [];
  if (!colons.length) return { kind: "collection", id: value };
  if (colons.length === 1) return { kind: "skill", selector: value };
  return { kind: "invalid" };
}

export function readCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  return parent
    .command("read")
    .description(
      "Read one object by its unified address: a Collection returns what browse returns, a Skill its exact SKILL.md, and a second argument reads one resource relative to the Skill Root. Binary assets use download.",
    )
    .addArgument(new Argument("<address>", "Collection ID, member selector or standalone :name"))
    .argument("[root-relative-path]")
    .action(async (address, path, _flags, action) => {
      const program = Effect.gen(function* () {
        const parsed = parseAddress(address);
        if (parsed.kind === "invalid")
          return yield* new ResourceNotFound({
            message: `Invalid read address: ${JSON.stringify(address)}`,
          });
        if (path !== undefined) {
          if (parsed.kind !== "skill")
            return yield* new ResourceNotFound({
              message: `A Collection has no resources: ${JSON.stringify(path)}`,
            });
          const resource = yield* api.readResource({ selector: parsed.selector, path }).pipe(
            Effect.catchTag("RESOURCE_NOT_FOUND", () =>
              Effect.fail(
                new ResourceNotFound({
                  message: `Resource not found: ${JSON.stringify(path)}\nUse skctl agent ls <selector> to inspect resources.`,
                }),
              ),
            ),
          );
          return yield* Effect.sync(() => void stdout.write(resource.text));
        }
        if (parsed.kind === "collection") {
          const output = yield* catalogOutput(api, parsed.id);
          return yield* Effect.sync(() => void stdout.write(output));
        }
        const loaded = yield* api.loadSkill({ selector: parsed.selector });
        yield* Effect.sync(() => void stdout.write(loaded.text));
      });
      await execute(action, agentFailure, program);
    });
}

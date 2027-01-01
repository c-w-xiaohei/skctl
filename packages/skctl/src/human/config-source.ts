import type { Command } from "commander";
import { Effect } from "effect";
import { InvalidArgument } from "@skctl/core";
import { humanFailure, type CommandContext } from "../command-context";
import {
  formatChange,
  formatObservation,
  revision,
  scope,
  scopeOptions,
  sourceBinding,
} from "./shared";

export function configSourceCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout } = context;
  const configs = parent
    .command("config-source")
    .description("Manage reusable Config origins and their adopted declarations.");
  scopeOptions(configs.command("register <kind> <id> <origin>"))
    .description(
      "Declare a reusable Config origin: local, git (Git protocol), or github (GitHub API with safe Git fallback). Remote Config Sources require --ref; observe and adopt separately.",
    )
    .option(
      "--root <root>",
      "Origin root for local or remote config sources; defaults to the origin root",
      "",
    )
    .option("--ref <ref>", "Required tracked ref for remote git and github Config Sources.")
    .action(async (kind, id, origin, flags, action) => {
      const program = Effect.gen(function* () {
        if (kind !== "local" && kind !== "git" && kind !== "github")
          return yield* new InvalidArgument({
            message: "Config Source kind must be local, git, or github",
          });
        if (kind !== "local" && flags.ref === undefined)
          return yield* new InvalidArgument({ message: "Remote Config Source requires --ref" });
        const { value } = yield* api.registerConfigSource({
          level: scope(flags)!,
          id,
          binding: sourceBinding(kind, origin, flags),
        });
        yield* Effect.sync(
          () => void stdout.write(formatChange(value, `Registered config source "${id}"`)),
        );
      });
      await execute(action, humanFailure, program);
    });
  scopeOptions(configs.command("remove <id>"), false)
    .description("Remove a directly declared Config Source at one scope.")
    .action(async (id, flags, action) => {
      const selectedScope = scope(flags, null);
      const program = Effect.gen(function* () {
        yield* api.removeConfig({ id, level: selectedScope });
        yield* Effect.sync(
          () =>
            void stdout.write(
              `Removed config source "${id}"${selectedScope ? ` from ${selectedScope} scope` : ""}.\n`,
            ),
        );
      });
      await execute(action, humanFailure, program);
    });
  configs
    .command("observe <id>")
    .option("--json")
    .action(async (id, flags, action) => {
      const program = Effect.gen(function* () {
        const { value } = yield* api.observeConfigSource({ id });
        yield* Effect.sync(
          () =>
            void stdout.write(
              formatObservation(value, !!flags.json, [
                ...(value.exactRevision ? [`revision ${value.exactRevision}`] : []),
                `config-source ${value.id}`,
                `kind ${value.kind}`,
                ...value.contributions.sources.map((source) => `source ${source.id}`),
                ...value.contributions.collections.map(
                  (collection) => `collection ${collection.id}`,
                ),
              ]),
            ),
        );
      });
      await execute(action, humanFailure, program);
    });
  configs
    .command("adopt <id>")
    .requiredOption("--revision <revision>", "Exact remote commit to adopt.", revision)
    .action(async (id, flags, action) => {
      const program = Effect.gen(function* () {
        yield* api.adoptConfigSource({ id, exactRevision: flags.revision });
        yield* Effect.sync(() => void stdout.write(`Adopted config source "${id}".\n`));
      });
      await execute(action, humanFailure, program);
    });
  configs.command("forget <id>").action(async (id, _flags, action) => {
    const program = Effect.gen(function* () {
      yield* api.forgetConfig({ id });
      yield* Effect.sync(() => void stdout.write(`Forgot adopted config source "${id}".\n`));
    });
    await execute(action, humanFailure, program);
  });
}

import type { Command } from "commander";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { ConfigSymlink, InvalidArgument } from "@skctl/core";
import { humanFailure, type CommandContext } from "../command-context";
import { filesystemFailure } from "./shared";

export function initCommand(parent: Command, context: CommandContext) {
  const { cwd, execute, stdout } = context;
  return parent
    .command("init [path]")
    .option("--host <host>", "project")
    .action(async (path, flags, action) => {
      const program = Effect.gen(function* () {
        if (flags.host !== "project" && flags.host !== "local")
          return yield* new InvalidArgument({ message: "Host must be project or local" });
        const root = resolve(cwd, path ?? ".");
        const file = join(root, flags.host === "local" ? "skctl.local.jsonc" : "skctl.jsonc");
        yield* Effect.tryPromise({
          try: () => mkdir(root, { recursive: true }),
          catch: filesystemFailure("Cannot create configuration directory", root),
        });
        const entry = yield* Effect.tryPromise({
          try: () =>
            lstat(file).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
              return undefined;
            }),
          catch: filesystemFailure("Cannot inspect configuration path", file),
        });
        if (entry?.isSymbolicLink())
          return yield* new ConfigSymlink({ message: `Configuration file is a symlink: ${file}` });
        if (entry && !entry.isFile())
          return yield* new InvalidArgument({
            message: `Configuration path is not an ordinary file: ${file}`,
          });
        if (!entry)
          yield* Effect.tryPromise({
            try: () => writeFile(file, "{}\n", { flag: "a" }),
            catch: filesystemFailure("Cannot write configuration file", file),
          });
        yield* Effect.sync(
          () =>
            void stdout.write(
              entry
                ? `Configuration file already exists at ${file}; contents were not changed or validated.\n`
                : `Initialized configuration at ${file}.\n`,
            ),
        );
      });
      await execute(action, humanFailure, program);
    });
}

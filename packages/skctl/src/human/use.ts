import { Option, type Command } from "commander";
import { Effect } from "effect";
import * as readline from "node:readline";
import { InvalidArgument, parseSelector, type UseWriteResult } from "@skctl/core";
import { humanFailure, type CommandContext } from "../command-context";
import { scope, scopeOptions } from "./shared";

/**
 * Hidden or control characters are escaped before anything reaches the terminal:
 * the display never carries a raw byte that could seize or overwrite what the
 * user believes they are approving. Escaping is display-only; byte counts and
 * confirmation digests always use the original bytes.
 */
// CRLF is tried before a lone CR so the line ending renders as itself.
const escapable = /\r\n|(?!\n|\t)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\r]/gu;

function escapeDisplay(text: string): { text: string; escaped: number } {
  let escaped = 0;
  const output = text.replace(escapable, (char) => {
    if (char === "\r\n") return char;
    escaped += 1;
    return `\\u{${char.codePointAt(0)!.toString(16)}}`;
  });
  return { text: output, escaped };
}

function formatUse(result: UseWriteResult) {
  const delta = result.use;
  const added = delta.after.filter((id) => !delta.before.includes(id));
  const removed = delta.before.filter((id) => !delta.after.includes(id));
  const retained = delta.after.filter((id) => delta.before.includes(id));
  return `Scope: ${result.level}. Added: ${added.join(", ") || "none"}. Retained: ${retained.join(", ") || "none"}. Removed: ${removed.join(", ") || "none"}.\n`;
}
export function useCommand(parent: Command, context: CommandContext) {
  const { api, execute, stdout, stderr, stdinIsTTY, stdoutIsTTY } = context;
  const use = parent
    .command("use")
    .description("Manage direct catalog roots declared at one configuration scope.");
  scopeOptions(use.command("list"))
    .description(
      "List direct catalog roots at one scope; this does not show the effective catalog.",
    )
    .option("--json")
    .addOption(
      new Option(
        "--effective",
        "Show effective entries: final address, requested and actual disclosure with their sources; configuration problems are reported on stderr",
      ).conflicts(["scope", "level", "g", "p", "l"]),
    )
    .action(async (flags, action) => {
      const program = Effect.gen(function* () {
        const selectedLevel = scope(flags);
        if (flags.effective) {
          const { value: listing, diagnostics } = yield* api.listEffectiveUse();
          if (flags.json) {
            return yield* Effect.sync(() => {
              stdout.write(`${JSON.stringify({ rows: listing.rows, diagnostics })}\n`);
            });
          }
          let escapedTotal = 0;
          const escaped = (text: string) => {
            const result = escapeDisplay(text);
            escapedTotal += result.escaped;
            return result.text;
          };
          const lines: string[] = [];
          for (const row of listing.rows) {
            const fields: string[] = [`requested ${row.requested}`, `effective ${row.effective}`];
            if (row.reason) fields.push(`reason ${row.reason}`);
            if (row.description !== undefined)
              fields.push(`description ${escaped(row.description)}`);
            if (row.sources.description)
              fields.push(`description-source ${escaped(row.sources.description.file)}`);
            fields.push(
              `source ${row.sources.disclose ? escaped(row.sources.disclose.file) : "default"}`,
            );
            if (row.declared.length)
              fields.push(
                `registered ${row.declared.map((owner) => escaped(owner.file)).join(", ")}`,
              );
            lines.push([escaped(row.address), ...fields].join("\t"));
          }
          const suffix = escapedTotal
            ? `${escapedTotal} hidden or control characters escaped in the display above\n`
            : "";
          // Configuration problems never displace the listing on stdout: each
          // diagnostic reports to stderr, escaped exactly like the rows themselves.
          const reports = diagnostics.map((diagnostic) => {
            const message = escapeDisplay(diagnostic.message).text;
            const file = diagnostic.location?.file;
            return `${message}\n  File: ${file !== undefined ? escapeDisplay(file).text : "unknown"}\n`;
          });
          return yield* Effect.sync(() => {
            stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}${suffix}`);
            stderr.write(reports.join("\n"));
          });
        }
        const { value } = yield* api.getWorkspace();
        yield* Effect.sync(() => {
          const collections =
            value.configs
              ?.find((item) => item.level === selectedLevel)
              ?.direct.collectionUse.map((item) => item.collection) ?? [];
          stdout.write(
            flags.json
              ? `${JSON.stringify({ scope: selectedLevel, collections })}\n`
              : `${collections.join("\n")}${collections.length ? "\n" : ""}`,
          );
        });
      });
      await execute(action, humanFailure, program);
    });
  scopeOptions(use.command("add [id]"))
    .description(
      "Add one direct catalog root at one scope, or register an installed standalone Skill with --skill.",
    )
    .addHelpText(
      "after",
      "\nRepository-derived Collections need this separately to appear as global catalog roots:\n\n  use add <owner/repository> -g\n",
    )
    .option("--disclose <level>", "Disclosure level for this entry: description or body")
    .option("--description <text>", "Entry-specific description replacing the object's own")
    .option(
      "--skill <source-path...>",
      "Register an installed standalone Skill by its exact source and path",
    )
    .option("--as <alias>", "Stable alias for a standalone entry; defaults to the Skill name")
    .action(async (collection, flags, action) => {
      const program = Effect.gen(function* () {
        const disclose = flags.disclose as string | undefined;
        if (disclose !== undefined && disclose !== "description" && disclose !== "body")
          return yield* new InvalidArgument({
            message: `--disclose must be description or body, got ${JSON.stringify(disclose)}`,
          });
        const skillValues = flags.skill as string[] | undefined;
        if (skillValues && collection)
          return yield* new InvalidArgument({
            message: "--skill cannot be combined with a positional target",
          });
        if (skillValues && skillValues.length !== 2)
          return yield* new InvalidArgument({
            message: "--skill requires exactly one source id and one skill path",
          });
        if (flags.as !== undefined && !skillValues && !collection?.includes(":"))
          return yield* new InvalidArgument({
            message: "--as only applies to a standalone Skill registration",
          });
        const description = flags.description as string | undefined;
        const given = {
          ...(disclose !== undefined ? { disclose: disclose as "description" | "body" } : {}),
          ...(description !== undefined ? { description } : {}),
        };
        let address: { readonly source: string; readonly path: string } | undefined;
        if (skillValues) {
          const [source, path] = skillValues;
          address = { source: source!, path: path! };
        } else if (collection && (collection.match(/:/gu) ?? []).length === 1) {
          const { value: workspace } = yield* api.getWorkspace();
          if (workspace.effective.status !== "complete")
            return yield* new InvalidArgument({ message: "Configuration is incomplete" });
          const selector = yield* parseSelector(collection).pipe(
            Effect.mapError(
              () =>
                new InvalidArgument({
                  message: `Member address does not resolve to an installed Skill: ${collection}`,
                }),
            ),
          );
          const member = workspace.effective.collectionsView
            .find((candidate) => candidate.id === selector.source)
            ?.members.find((candidate) => candidate.name === selector.skill);
          if (!member)
            return yield* new InvalidArgument({
              message: `Member address does not resolve to an installed Skill: ${collection}`,
            });
          address = member.address;
        }
        if (address) {
          const { value } = yield* api.addSkillUse({
            level: scope(flags)!,
            address,
            ...(flags.as !== undefined ? { alias: flags.as as string } : {}),
            ...given,
          });
          return yield* Effect.sync(
            () => void stdout.write(`Registered standalone Skill :${value.alias}.\n`),
          );
        }
        if (!collection)
          return yield* new InvalidArgument({
            message: "A Collection ID, member address or --skill registration is required",
          });
        if ((collection.match(/:/gu) ?? []).length > 1)
          return yield* new InvalidArgument({
            message: `Invalid use target: ${JSON.stringify(collection)}`,
          });
        const { value } = yield* api.addUse({
          level: scope(flags)!,
          collection,
          ...given,
        });
        yield* Effect.sync(() => void stdout.write(formatUse(value)));
      });
      await execute(action, humanFailure, program);
    });
  scopeOptions(use.command("remove <id>"))
    .description("Remove one direct catalog root or standalone entry from one scope.")
    .action(async (collection, flags, action) => {
      const program = Effect.gen(function* () {
        if (collection.startsWith(":")) {
          const { value } = yield* api.removeSkillUse({
            level: scope(flags)!,
            alias: collection.slice(1),
          });
          return yield* Effect.sync(
            () =>
              void stdout.write(
                value.existed
                  ? `Removed standalone entry ${collection}.\n`
                  : `Standalone entry ${collection} is not registered; nothing changed.\n`,
              ),
          );
        }
        const { value } = yield* api.removeUse({
          level: scope(flags)!,
          collection,
        });
        yield* Effect.sync(() => void stdout.write(formatUse(value)));
      });
      await execute(action, humanFailure, program);
    });
  scopeOptions(use.command("set <collection...>"))
    .description("Replace all direct catalog roots at one scope.")
    .action(async (collections, flags, action) => {
      const program = Effect.gen(function* () {
        const { value } = yield* api.setUse({
          level: scope(flags)!,
          collections,
        });
        yield* Effect.sync(() => void stdout.write(formatUse(value)));
      });
      await execute(action, humanFailure, program);
    });
  // Authorization entry point: the exact content is displayed on the real terminal
  // first, and only an explicit affirmative answer writes the grant.
  use
    .command("approve <address>")
    .description(
      "Authorize automatic body disclosure for one collection or skill entry after reviewing its exact content on an interactive terminal.",
    )
    .action(async (address, _flags, action) => {
      const program = Effect.gen(function* () {
        if (!stdinIsTTY || !stdoutIsTTY)
          return yield* new InvalidArgument({
            message:
              "Approving body disclosure requires interactive terminal confirmation. " +
              "Run this command in a terminal; it cannot be approved non-interactively.",
          });
        const capture = api.captureBodyCandidate(address);
        const review = yield* api.reviewBody(capture);
        if (review.global) {
          yield* Effect.sync(() => {
            stdout.write(
              `${escapeDisplay(review.address).text} is fully controlled by your global configuration; ` +
                `its body expands automatically and needs no authorization. Nothing was written.\n`,
            );
          });
          return;
        }
        const bytes = Buffer.byteLength(review.body, "utf8");
        const provenance =
          `entry ${review.kind} ${review.address}\n` +
          `source ${review.sources.join(", ")}\n` +
          `size ${bytes} bytes\n`;
        const body = escapeDisplay(review.body);
        const source = escapeDisplay(provenance);
        const controls = body.escaped + source.escaped;
        yield* Effect.sync(() => {
          stdout.write(
            `The following content enters the agent context verbatim.\n\n` +
              `${body.text}\n\n` +
              `${source.text}` +
              (controls > 0
                ? `${controls} hidden or control characters escaped in the display above\n`
                : ""),
          );
        });
        const answer = yield* Effect.callback<string | undefined>((resume) => {
          // terminal:false keeps the tty canonical, so ISIG turns ^C into a real SIGINT.
          stdout.write("Approve this exact content? [y/N] ");
          const rl = readline.createInterface({
            input: process.stdin,
            terminal: false,
          });
          // rl.close() emits "close" synchronously; the flag keeps that re-entrant decline inert.
          let settled = false;
          const done = (line: string | undefined) => {
            if (settled) return;
            settled = true;
            rl.close();
            resume(Effect.succeed(line));
          };
          rl.question("", (line) => done(line));
          rl.once("close", () => done(undefined));
          return Effect.sync(() => rl.close());
        });
        if (!answer || !["y", "yes"].includes(answer.trim().toLowerCase())) {
          yield* Effect.sync(() => {
            stdout.write("Declined; nothing was written.\n");
          });
          return;
        }
        yield* review.confirm;
        yield* Effect.sync(() => {
          stdout.write(`Approved body disclosure for ${escapeDisplay(review.address).text}.\n`);
        });
      });
      await execute(action, humanFailure, program, { interactive: true });
    });
  // Revocation is a privilege reduction, not an expansion: no terminal
  // confirmation is required and only this entry's own grant record can change.
  use
    .command("revoke <address>")
    .description("Revoke the body disclosure grant for one collection or skill entry.")
    .action(async (address, _flags, action) => {
      const program = Effect.gen(function* () {
        const { value: workspace } = yield* api.getWorkspace();
        const kind = address.startsWith(":") ? ("skill" as const) : ("collection" as const);
        const existed = yield* api.revokeBody({ project: workspace.project, kind, address });
        const shown = escapeDisplay(address).text;
        yield* Effect.sync(() => {
          stdout.write(
            existed
              ? `Revoked body disclosure for ${shown}.\n`
              : `No body disclosure grant exists for ${shown}; nothing changed.\n`,
          );
        });
      });
      await execute(action, humanFailure, program);
    });
}

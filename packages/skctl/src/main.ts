import { Command, CommanderError } from "commander";
import { Cause } from "effect";
import { InvalidArgument } from "@skctl/core";
import { registerHumanCommands } from "./human";
import { agentCommand } from "./agent";
import {
  agentFailure,
  createCommandContext,
  humanFailure,
  type CommandOptions,
  type FailureCode,
} from "./command-context";
import { launchInstalledTui } from "./tui-launcher";
import { IntegrationError } from "@skctl/integrations";
import { integrationCommand } from "./human/integration";

export interface MainOptions extends CommandOptions {
  readonly stdinIsTTY?: boolean;
  readonly stdoutIsTTY?: boolean;
  readonly launchTui?: typeof launchInstalledTui;
}

export async function runMain(argv: readonly string[], options: MainOptions = {}): Promise<number> {
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutIsTTY = options.stdoutIsTTY ?? process.stdout.isTTY === true;
  let code = 0;
  const setExitCode = (status: number) => {
    code = status;
  };
  const context = createCommandContext(options, setExitCode);
  const { cwd, stdout, stderr } = context;
  const command = new Command("skctl")
    .exitOverride()
    .enablePositionalOptions()
    .addHelpCommand(true)
    .configureOutput({
      writeOut: (value) => void stdout.write(value),
      writeErr: (value) => void stderr.write(value),
    })
    .option("--project <path>", "Resolve project and local declarations from this path.");
  registerHumanCommands(command, context);
  integrationCommand(command, context, setExitCode);
  const agent = agentCommand(command, context);
  let failureCode: FailureCode = humanFailure;
  const launch = async (project?: string) => {
    failureCode = agentFailure;
    if (!stdinIsTTY || !stdoutIsTTY)
      throw new InvalidArgument({
        message: "sktui requires an interactive input/output terminal.",
      });
    try {
      code = await (options.launchTui ?? launchInstalledTui)({ cwd, project });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("sktui is not installed."))
        throw new InvalidArgument({ message: error.message });
      throw error;
    }
  };
  const tui = command
    .command("tui")
    .description("Open the installed sktui in an interactive terminal.")
    .action(() => launch(tui.optsWithGlobals().project));
  for (const child of command.commands)
    child.option("--project <path>", "Resolve project and local declarations from this path.");
  command
    .allowExcessArguments()
    .hook("preSubcommand", (_parent, child) => {
      if (child === agent || child === tui) failureCode = agentFailure;
    })
    .action(async () => {
      if (command.args.length) command.error(`unknown command '${command.args[0]}'`);
      if (stdinIsTTY && stdoutIsTTY) await launch(command.opts().project);
      else command.outputHelp();
    });
  try {
    await command.parseAsync(argv, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode === 0 ? 0 : failureCode;
    // Only known host errors may supply a message outside the Effect error channel.
    if (error instanceof IntegrationError) context.fail(failureCode, error);
    else
      context.fail(
        failureCode,
        error instanceof InvalidArgument ? Cause.fail(error) : Cause.die(error),
      );
  }
  return code;
}

if (import.meta.main) {
  const code = await runMain(process.argv.slice(2));
  process.exitCode = code;
}

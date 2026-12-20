/**
 * Orion Code - CLI entry point
 */

import chalk from 'chalk';
import {
  DEFAULT_UI_RENDERER,
  resolveUIRenderer,
  SUPPORTED_UI_RENDERERS,
  type UIRenderer,
} from './services/config';
import type { PrintOutputFormat } from './print-ui/launch';
import { collectWorkspaceDiff, formatWorkspaceDiff } from './services/workspace-diff';
import { createCommitPlan, formatCommitPlan } from './services/commit-plan';
import type { OrionCodeUiRuntime } from './runtime/ui-events';
import { PACKAGE_VERSION } from './product/version';

const BRAND = chalk.hex('#FF6B35');
const ACCENT = chalk.hex('#00D4AA');
const DIM = chalk.dim;
const ERROR = chalk.red;

const VERSION = PACKAGE_VERSION;

function showCliHelp(): void {
  console.log();
  console.log(BRAND('orion') + DIM(` v${VERSION}`));
  console.log(DIM('  Orion Code - goal-driven coding agent for the terminal.'));
  console.log();
  console.log(ACCENT('Usage:'));
  console.log('  orion             Start the default TUI renderer');
  console.log('  orion init        Set up the first model in this profile');
  console.log('  orion doctor      Run local diagnostics and exit');
  console.log('  orion acp         Serve an Agent Client Protocol v1 client over stdio');
  console.log('  orion rsi         Propose, evaluate, and review local Skill improvements');
  console.log('  orion mcp login <server>  Authorize a configured remote MCP server');
  console.log('  orion diff        Summarize current git workspace changes');
  console.log('  orion commit      Create a read-only commit plan and suggested message');
  console.log('  orion -p "task"   Run a non-interactive task');
  console.log('  orion -p -        Read the entire Print prompt from stdin');
  console.log('  orion --help      Show this help message');
  console.log('  orion --version   Show version');
  console.log('  orion --ui tui    Start the default TUI renderer explicitly');
  console.log('  orion --ui terminal  Start the technical terminal UI for diagnostics');
  console.log();
  console.log(ACCENT('Options:'));
  console.log('  -h, --help     Show help');
  console.log('  -v, --version  Show version');
  console.log('  -p, --print    Run a non-interactive task');
  console.log(`  --ui <mode>    UI renderer: ${SUPPORTED_UI_RENDERERS.join(', ')}`);
  console.log('  --output-format <text|json|jsonl>  Print-mode output format');
  console.log('  --strict-exit  Use the JSONL exit-code contract with text or JSON');
  console.log('  --resume <session-id>  Load a saved session before the print prompt');
  console.log('  --output-schema <file>  Validate the final Print reply against a JSON Schema');
  console.log('  -o, --output-last-message <file>  Write the final Print reply to a file');
  console.log();
  console.log(DIM('tui is the default product UI. terminal is the technical fallback.'));
  console.log();
}

interface CliOptions {
  uiRenderer: UIRenderer;
  printMode: boolean;
  outputFormat: PrintOutputFormat;
  strictExit: boolean;
  resumeSessionId?: string;
  outputSchemaPath?: string;
  lastMessagePath?: string;
  outputOptionError?: string;
  promptArgs: string[];
}

function parseCliOptions(args: string[]): CliOptions {
  let uiRenderer: UIRenderer = DEFAULT_UI_RENDERER;
  let printMode = false;
  let outputFormat: PrintOutputFormat = 'text';
  let strictExit = false;
  let resumeSessionId: string | undefined;
  let outputSchemaPath: string | undefined;
  let lastMessagePath: string | undefined;
  let outputOptionError: string | undefined;
  const promptArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      promptArgs.push(...args.slice(i + 1));
      break;
    }

    if (arg === '-p' || arg === '--print') {
      printMode = true;
      continue;
    }
    if (arg === '--strict-exit') {
      strictExit = true;
      continue;
    }
    if (arg === '--resume' || arg.startsWith('--resume=')) {
      resumeSessionId = arg === '--resume' ? (args[++i] ?? '') : arg.slice('--resume='.length);
      continue;
    }

    const equals = arg.indexOf('=');
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (flag === '--output-schema' || flag === '--output-last-message' || flag === '-o') {
      const next = args[i + 1];
      const path =
        equals >= 0 ? arg.slice(equals + 1) : next && !next.startsWith('-') ? args[++i] : '';
      if (!path.trim()) {
        outputOptionError ??= `Specify a file path for ${flag}.`;
      } else if (flag === '--output-schema') {
        outputSchemaPath = path;
      } else {
        lastMessagePath = path;
      }
      continue;
    }

    const uiValue =
      arg === '--ui'
        ? (args[i + 1] ?? '')
        : arg.startsWith('--ui=')
          ? arg.slice('--ui='.length)
          : undefined;

    if (uiValue !== undefined) {
      if (arg === '--ui') i++;
      const resolvedRenderer = resolveUIRenderer(uiValue);
      if (resolvedRenderer) {
        uiRenderer = resolvedRenderer;
        continue;
      }

      console.error(ERROR(`Invalid --ui value: ${uiValue}`));
      console.error(DIM(`Expected: ${SUPPORTED_UI_RENDERERS.join(', ')}`));
      process.exit(1);
    }

    const outputFormatValue =
      arg === '--output-format'
        ? (args[i + 1] ?? '')
        : arg.startsWith('--output-format=')
          ? arg.slice('--output-format='.length)
          : undefined;

    if (outputFormatValue !== undefined) {
      if (arg === '--output-format') i++;
      if (
        outputFormatValue === 'text' ||
        outputFormatValue === 'json' ||
        outputFormatValue === 'jsonl'
      ) {
        outputFormat = outputFormatValue;
        continue;
      }

      console.error(ERROR(`Invalid --output-format value: ${outputFormatValue}`));
      console.error(DIM('Expected: text, json, jsonl'));
      process.exit(1);
    }

    promptArgs.push(arg);
  }

  return {
    uiRenderer,
    printMode,
    outputFormat,
    strictExit,
    resumeSessionId,
    outputSchemaPath,
    lastMessagePath,
    outputOptionError,
    promptArgs,
  };
}

async function bootstrapRuntime(uiRenderer: UIRenderer): Promise<OrionCodeUiRuntime> {
  const { createProductUiRuntime } = await import('./runtime/product-bootstrap');
  return createProductUiRuntime({
    cwd: process.cwd(),
    uiRenderer,
    shutdownReason: 'Orion CLI shutdown',
  });
}

function readMaxFiles(args: readonly string[], fallback: number): number {
  const flag = '--max-files';
  const prefix = `${flag}=`;
  const index = args.indexOf(flag);
  const raw =
    index >= 0 ? args[index + 1] : args.find(arg => arg.startsWith(prefix))?.slice(prefix.length);
  const value = Number(raw ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === 'mcp' && args[1] === 'login') {
    if (args.length !== 3 || args[2].startsWith('-')) {
      console.error('Usage: orion mcp login <server>');
      process.exitCode = 1;
      return;
    }
    const { createFirstPartyMcpAdapterV1, loadFirstPartyMcpConfigurationV1 } =
      await import('./runtime/mcp');
    const abort = new AbortController();
    const cancel = () => abort.abort();
    process.once('SIGINT', cancel);
    try {
      const adapter = createFirstPartyMcpAdapterV1({ config: loadFirstPartyMcpConfigurationV1() });
      await adapter.login(
        args[2],
        url => console.log(`Open this link to authorize MCP:\n${url.href}`),
        abort.signal
      );
      console.log('MCP authentication ready.');
    } catch (error) {
      console.error(ERROR(error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    } finally {
      process.removeListener('SIGINT', cancel);
    }
    return;
  }
  if (args[0] === 'rsi') {
    const { runRsiCommand } = await import('./commands/rsi-command');
    try {
      await runRsiCommand(args.slice(1));
    } catch (error) {
      console.error(ERROR(error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    }
    return;
  }
  const separator = args.indexOf('--');
  const optionArgs = separator === -1 ? args : args.slice(0, separator);
  if (optionArgs.includes('--help') || optionArgs.includes('-h')) {
    showCliHelp();
    process.exit(0);
  }
  if (optionArgs.includes('--version') || optionArgs.includes('-v')) {
    console.log(`orion v${VERSION}`);
    process.exit(0);
  }
  if (args[0] === 'acp' && args.length === 1) {
    const { runAcpStdio } = await import('./acp/stdio');
    await runAcpStdio();
    return;
  }
  // ACP clients append the Terminal Auth arguments to the usual agent launch command.
  if (
    (args[0] === 'init' && args.length === 1) ||
    (args[0] === 'acp' && args[1] === 'init' && args.length === 2)
  ) {
    const { runInitCommand } = await import('./commands/init-command');
    process.exitCode = await runInitCommand();
    return;
  }

  const options = parseCliOptions(args);
  const command = options.printMode ? undefined : options.promptArgs[0];
  if (
    !options.printMode &&
    (options.outputSchemaPath || options.lastMessagePath || options.outputOptionError)
  ) {
    console.error(ERROR('Final output options require --print.'));
    process.exitCode = 1;
    return;
  }
  if (
    !options.printMode &&
    (options.outputFormat === 'jsonl' ||
      options.strictExit ||
      options.resumeSessionId !== undefined)
  ) {
    console.error(ERROR('JSONL, --strict-exit and --resume require --print.'));
    process.exitCode = 1;
    return;
  }

  if (command === 'diff') {
    const maxFiles = readMaxFiles(options.promptArgs, 40);
    const report = collectWorkspaceDiff({ cwd: process.cwd(), maxFiles });
    const output =
      options.outputFormat === 'json'
        ? JSON.stringify(report, null, 2)
        : formatWorkspaceDiff(report, { maxFiles });
    process.stdout.write(`${output}\n`);
    process.exitCode = report.isGitRepo ? 0 : 1;
    return;
  }

  if (command === 'commit') {
    const plan = createCommitPlan({
      cwd: process.cwd(),
      maxFiles: readMaxFiles(options.promptArgs, 20),
    });
    const output =
      options.outputFormat === 'json' ? JSON.stringify(plan, null, 2) : formatCommitPlan(plan);
    process.stdout.write(`${output}\n`);
    process.exitCode = plan.diff.isGitRepo ? 0 : 1;
    return;
  }

  if (command === 'doctor') {
    const { collectDoctorReport, formatDoctorReport, hasDoctorFailures } =
      await import('./services/doctor');
    const runtime = await bootstrapRuntime(options.uiRenderer);
    const report = collectDoctorReport({
      cwd: runtime.cwd,
      config: runtime.config,
      store: runtime.store,
      llm: runtime.llm,
      compactCoordinator: runtime.compactCoordinator,
      getSession: runtime.getSession,
    });
    const output =
      options.outputFormat === 'json'
        ? JSON.stringify(report, null, 2)
        : formatDoctorReport(report);
    process.stdout.write(`${output}\n`);
    await runtime.shutdown();
    process.exit(hasDoctorFailures(report) ? 1 : 0);
  }

  if (options.printMode) {
    const { runPrintCommand } = await import('./print-ui/launch');
    process.exit(await runPrintCommand(options.promptArgs, options));
  }

  if (command !== undefined) {
    console.error(ERROR(`Unexpected argument: ${command}`));
    console.error(DIM('Use -p/--print to run a non-interactive prompt.'));
    process.exitCode = 1;
    return;
  }

  const runtime = await bootstrapRuntime(options.uiRenderer);
  if (options.uiRenderer === 'tui') {
    const { launchTuiUI } = await import('./tui-ui/launch');
    await launchTuiUI(runtime);
  } else {
    const { launchTerminalUI } = await import('./terminal-ui/launch');
    await launchTerminalUI(runtime);
  }
}

main().catch(async error => {
  console.error(ERROR('[Orion Code] Fatal error:'), error);
  process.exit(1);
});

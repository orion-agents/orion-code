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
  console.log('  orion doctor      Run local diagnostics and exit');
  console.log('  orion acp         Serve an Agent Client Protocol v1 client over stdio');
  console.log('  orion rsi         Propose, evaluate, and review local Skill improvements');
  console.log('  orion diff        Summarize current git workspace changes');
  console.log('  orion commit      Create a read-only commit plan and suggested message');
  console.log('  orion -p "task"   Run an experimental non-interactive task');
  console.log('  orion --help      Show this help message');
  console.log('  orion --version   Show version');
  console.log('  orion --ui tui    Start the default TUI renderer explicitly');
  console.log('  orion --ui terminal  Start the technical terminal UI for diagnostics');
  console.log();
  console.log(ACCENT('Options:'));
  console.log('  -h, --help     Show help');
  console.log('  -v, --version  Show version');
  console.log('  -p, --print    Experimental non-interactive print mode');
  console.log(`  --ui <mode>    UI renderer: ${SUPPORTED_UI_RENDERERS.join(', ')}`);
  console.log('  --output-format <text|json>  Print-mode output format');
  console.log();
  console.log(
    DIM('tui is the default product UI. terminal is the technical fallback; print is experimental.')
  );
  console.log();
}

interface CliOptions {
  uiRenderer: UIRenderer;
  printMode: boolean;
  outputFormat: PrintOutputFormat;
  promptArgs: string[];
}

function parseCliOptions(args: string[]): CliOptions {
  let uiRenderer: UIRenderer = DEFAULT_UI_RENDERER;
  let printMode = false;
  let outputFormat: PrintOutputFormat = 'text';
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

    const uiValue =
      arg === '--ui'
        ? args[i + 1]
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
        ? args[i + 1]
        : arg.startsWith('--output-format=')
          ? arg.slice('--output-format='.length)
          : undefined;

    if (outputFormatValue !== undefined) {
      if (arg === '--output-format') i++;
      if (outputFormatValue === 'text' || outputFormatValue === 'json') {
        outputFormat = outputFormatValue;
        continue;
      }

      console.error(ERROR(`Invalid --output-format value: ${outputFormatValue}`));
      console.error(DIM('Expected: text, json'));
      process.exit(1);
    }

    promptArgs.push(arg);
  }

  return { uiRenderer, printMode, outputFormat, promptArgs };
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
  if (args.includes('--help') || args.includes('-h')) {
    showCliHelp();
    process.exit(0);
  }
  if (args.includes('--version') || args.includes('-v')) {
    console.log(`orion v${VERSION}`);
    process.exit(0);
  }
  if (args[0] === 'acp' && args.length === 1) {
    const { runAcpStdio } = await import('./acp/stdio');
    await runAcpStdio();
    return;
  }

  const options = parseCliOptions(args);
  const command = options.printMode ? undefined : options.promptArgs[0];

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
    const { launchPrintMode, readPromptFromStdinIfAvailable } = await import('./print-ui/launch');
    const prompt = options.promptArgs.join(' ').trim() || (await readPromptFromStdinIfAvailable());
    if (!prompt) {
      console.error(ERROR('Print mode requires a prompt argument or piped stdin.'));
      process.exitCode = 1;
      return;
    }
    const runtime = await bootstrapRuntime(options.uiRenderer);
    const exitCode = await launchPrintMode(runtime, prompt, { outputFormat: options.outputFormat });
    process.exit(exitCode);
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

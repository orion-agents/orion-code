import { buildTool } from '../../framework/tool';
import { coreToolDescriptorV1 } from '../../runtime/core-tools/descriptors';
import {
  DEFAULT_PROCESS_YIELD_MS,
  MAX_PROCESS_INPUT_BYTES,
  MAX_PROCESS_YIELD_MS,
} from '../../runtime/shell-process-sessions';
import { validateOptionalSafeInteger } from './common';

const descriptor = coreToolDescriptorV1('process_session');

export const coreTool = buildTool({
  name: descriptor.name,
  aliases: [...descriptor.aliases],
  description: descriptor.description,
  parameters: structuredClone(descriptor.parameters),
  async execute(args, context) {
    const { action, input, eof, processId, yieldMs } = args;
    if (!context.shellProcesses) {
      return {
        success: false,
        output: '',
        error: 'Process sessions require an active runtime turn.',
      };
    }
    return context.shellProcesses.operate({
      processId: processId as string,
      action: action as 'poll' | 'write' | 'cancel',
      input: input as string | undefined,
      eof: eof === true,
      projectRoot: context.cwd,
      yieldMs: (yieldMs as number | undefined) ?? DEFAULT_PROCESS_YIELD_MS,
      signal: context.abortSignal,
    });
  },
  validateInput(args) {
    if (typeof args.processId !== 'string' || !args.processId.trim()) {
      return 'process_session requires a processId from an interactive exec_command in this turn. To run a new command or test, call exec_command with the command argument.';
    }
    if (args.action !== 'poll' && args.action !== 'write' && args.action !== 'cancel') {
      return 'process_session action must be poll, write, or cancel';
    }
    if (args.action === 'write') {
      if (
        typeof args.input !== 'string' ||
        Buffer.byteLength(args.input, 'utf8') > MAX_PROCESS_INPUT_BYTES
      ) {
        return `process_session write requires input of at most ${MAX_PROCESS_INPUT_BYTES} UTF-8 bytes`;
      }
    } else if (args.input !== undefined) {
      return 'process_session input is only valid for write';
    }
    if (args.eof !== undefined) {
      if (args.action !== 'write') return 'process_session eof is only valid for write';
      if (typeof args.eof !== 'boolean') return 'process_session eof must be boolean';
    }
    return validateOptionalSafeInteger(args, 'process_session', 'yieldMs', 0, MAX_PROCESS_YIELD_MS);
  },
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  userFacingName: args => `Process ${String(args.action)}`,
});

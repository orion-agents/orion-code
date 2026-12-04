/** Command definitions extracted from the stable slash-command registry. */

import type { SlashCommand } from './types';
import { retiredCommandNotice } from './retired-commands';
import {
  showHarness,
  handleSkills,
  handleSkill,
  handleMemory,
} from './context-tool-command-handlers';

export const CONTEXT_COMMANDS: SlashCommand[] = [
  {
    name: 'context',
    description: 'Show context usage or explain harness diagnostics',
    argumentHint: '[show|explain [--json]]',
    category: 'context',
    priority: 5,
    type: 'builtin',
    execution: 'builtin',
    risk: 'read-only',
    execute: (ctx, args) => {
      const [subcommand = 'show', ...options] = args
        .trim()
        .toLowerCase()
        .split(/\s+/u)
        .filter(Boolean);
      if (subcommand === 'show' && options.length === 0) return showHarness(ctx, 'show');
      if (subcommand === 'explain' && (options.length === 0 || options.join(' ') === '--json')) {
        return showHarness(ctx, 'explain', options.length > 0);
      }
      return {
        success: false,
        error:
          retiredCommandNotice('context', args.trim()) ?? 'Usage: /context [show|explain [--json]]',
      };
    },
  },
  {
    name: 'skills',
    description: 'List loaded skills (built-in / user / project)',
    category: 'context',
    priority: 20,
    type: 'builtin',
    execution: 'builtin',
    risk: 'read-only',
    execute: ctx => handleSkills(ctx),
  },
  {
    name: 'skill',
    aliases: ['use-skill', 'activate-skill'],
    description: 'Activate a loaded skill for one chat turn',
    argumentHint: '<name> <task>',
    category: 'context',
    priority: 21,
    type: 'chat',
    execution: 'agent-workflow',
    risk: 'state-write',
    execute: (ctx, args) => handleSkill(ctx, args),
  },
  {
    name: 'memories',
    aliases: ['memory'],
    description: 'Show memory status, validate references, or rebuild the semantic index',
    argumentHint: '[validate|reindex]',
    category: 'context',
    priority: 30,
    type: 'builtin',
    execution: 'builtin',
    risk: 'state-write',
    execute: (ctx, args) => handleMemory(ctx, args),
  },
];

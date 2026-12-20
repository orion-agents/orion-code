/** Command definitions extracted from the stable slash-command registry. */

import type { SlashCommand } from './types';
import { handleTools, handleMcp } from './context-tool-command-handlers';

export const TOOL_COMMANDS: SlashCommand[] = [
  {
    name: 'tools',
    aliases: ['tool'],
    description: 'List available built-in and MCP tools',
    category: 'tools',
    priority: 10,
    type: 'builtin',
    execution: 'builtin',
    risk: 'read-only',
    execute: ctx => handleTools(ctx),
  },
  {
    name: 'mcp',
    description: 'Show MCP servers or use /mcp login <server>',
    category: 'tools',
    priority: 20,
    type: 'builtin',
    execution: 'builtin',
    risk: 'read-only',
    execute: (ctx, args) => handleMcp(ctx, args),
  },
];

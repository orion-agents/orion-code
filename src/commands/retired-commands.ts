const RETIRED_COMMAND_REPLACEMENTS = new Map([
  ['harness', 'Use /context explain to inspect harness diagnostics.'],
  ['safety', 'Use /doctor to check the runtime and tools.'],
  [
    'context clear',
    'Use /new to start another session. Use /resume to reopen saved conversations.',
  ],
  ['context harness', 'Use /context explain to inspect harness diagnostics.'],
  ['clear', 'Use /new to start another session. Use /resume to reopen saved conversations.'],
  ['redraw', 'Press Ctrl+L in the TUI to redraw.'],
  ['security', 'Use /skill security-check <task>.'],
  ['audit', 'Use /skill security-check <task>.'],
  ['test-gen', 'Use /skill test-gen <task>.'],
  ['tests', 'Use /skill test-gen <task>.'],
]);

export function retiredCommandNotice(name: string, args = ''): string | undefined {
  const key = name === 'context' ? name + ' ' + args.toLowerCase().split(/\s+/u, 1)[0] : name;
  const replacement = RETIRED_COMMAND_REPLACEMENTS.get(key);
  return replacement ? `/${key} was retired in v0.4.6. ${replacement}` : undefined;
}

import { findCommand, getVisibleCommands } from '../src/commands';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createSession } from '../src/services/session-storage';

describe('v0.1.5 command migration roots', () => {
  it('registers high-value domain roots with typed subcommands', () => {
    expect(findCommand('session')).toMatchObject({
      id: 'builtin.session.session',
      argumentSchema: { kind: 'subcommands', subcommands: ['list', 'info', 'rename'] },
    });
    expect(findCommand('context')).toMatchObject({
      id: 'builtin.context.context',
      argumentSchema: {
        kind: 'subcommands',
        subcommands: ['show', 'explain'],
      },
    });
    expect(findCommand('rewind')?.id).toBe('builtin.session.rewind');
    expect(findCommand('subagents')?.id).toBe('builtin.diagnostics.subagents');
    expect(findCommand('research')?.id).toBe('builtin.workflow.research');
  });

  it('removes old command roots from execution and discovery surfaces', () => {
    for (const name of [
      'sessions',
      'session-rename',
      'context-clear',
      'clear-history',
      'models',
      'loop-stats',
      'checkpoint',
      'cost',
      'agents',
      'permissions',
    ]) {
      expect(findCommand(name)).toBeUndefined();
    }
    const visible = new Set(getVisibleCommands().map(command => command.name));
    expect(visible.has('sessions')).toBe(false);
    expect(visible.has('session-rename')).toBe(false);
    expect(visible.has('context-clear')).toBe(false);
    expect(visible.has('agents')).toBe(false);
    expect(visible.has('permissions')).toBe(false);
    expect(visible.has('checkpoint')).toBe(false);
  });

  it('keeps retired roots out of the catalog and aliases scoped to canonical descriptors', () => {
    for (const retired of [
      'clear',
      'harness',
      'safety',
      'redraw',
      'security',
      'audit',
      'test-gen',
      'tests',
    ]) {
      expect(findCommand(retired)).toBeUndefined();
    }
    expect(findCommand('exit')).toBe(findCommand('quit'));
    expect(findCommand('q')).toBe(findCommand('quit'));
    expect(findCommand('memory')).toBe(findCommand('memories'));
    expect(findCommand('new')).toMatchObject({
      id: 'builtin.session.new',
      busyPolicy: 'reject-busy',
    });
    expect(findCommand('rename')).toMatchObject({
      id: 'builtin.session.rename',
      busyPolicy: 'reject-busy',
    });
  });

  it('keeps session fork discoverable only in the TUI', () => {
    expect(getVisibleCommands('tui').map(command => command.name)).toContain('fork');
    expect(getVisibleCommands('terminal').map(command => command.name)).not.toContain('fork');
  });

  it('lists the stable primary TUI commands', () => {
    const primary = getVisibleCommands('tui').filter(command => command.audience === 'primary');
    expect(primary.map(command => command.name)).toEqual([
      'goal',
      'plan',
      'diff',
      'review',
      'new',
      'resume',
      'fork',
      'rename',
      'compact',
      'context',
      'model',
      'effort',
      'help',
      'status',
      'theme',
      'keymap',
      'queue',
      'quit',
    ]);
  });

  it('returns typed session info without reading transcript content', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-command-session-info-'));
    const previous = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = join(root, 'config');
    try {
      const session = createSession(root, 'test-model');
      session.effortPreference = 'high';
      const result = await findCommand('session')!.execute(
        {
          cwd: root,
          getSession: () => session,
        } as never,
        'info'
      );
      expect(result).toMatchObject({ success: true });
      expect(result.output).toContain(`Session ${session.id}`);
      expect(result.output).toContain('Effort: high');
    } finally {
      if (previous === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
      else process.env.ORION_CODE_CONFIG_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * v0.3.28 — `/review` command wiring (plan S4). The slash command must parse
 * typed selectors, refuse unrecognized input with usage text (never falling
 * back to ordinary chat), and require a configured model.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WORKFLOW_COMMANDS } from '../src/commands/workflow-commands';
import type { CommandContext } from '../src/commands/types';
import { Store } from '../src/framework/store';
import { AgentRuntimeController } from '../src/runtime/agent-runtime-controller';
import type { AgentRuntimeEvent } from '../src/runtime/agent-runtime-protocol';
import { loadConfig } from '../src/services/config';

function minimalContext(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    cwd: mkdtempSync(join(tmpdir(), 'orion-review-cmd-')),
    config: {} as CommandContext['config'],
    store: {} as CommandContext['store'],
    llm: null,
    ...overrides,
  };
}

const reviewCommand = WORKFLOW_COMMANDS.find(command => command.name === 'review');
expect(reviewCommand).toBeDefined();

const createdCwds: string[] = [];

function trackedContext(overrides: Partial<CommandContext> = {}): CommandContext {
  const ctx = minimalContext(overrides);
  createdCwds.push(ctx.cwd);
  return ctx;
}

describe('v0.3.28 — /review command wiring', () => {
  afterEach(() => {
    while (createdCwds.length > 0) {
      rmSync(createdCwds.pop() as string, { recursive: true, force: true });
    }
  });

  test('unrecognized arguments return usage instead of continuing as chat', async () => {
    const result = await reviewCommand!.execute(trackedContext(), '--frobnicate');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Usage: /review');
    expect(result.continueAsChat).toBeUndefined();
  });

  test('a missing model is an explicit error, not a chat fallback', async () => {
    const result = await reviewCommand!.execute(trackedContext(), 'all');
    expect(result.success).toBe(false);
    expect(result.error).toContain('configured model');
    expect(result.continueAsChat).toBeUndefined();
  });

  test('the command is registered as a read-only builtin', () => {
    expect(reviewCommand?.risk).toBe('read-only');
    expect(reviewCommand?.execution).toBe('builtin');
    expect(reviewCommand?.category).toBe('workflow');
  });

  test('labels an anchored rename finding with the path on its own side', async () => {
    const ctx = trackedContext();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ctx.cwd });
    git('init', '-q', '-b', 'main');
    const lines = ['first', 'original', 'third', 'fourth', 'fifth', 'sixth', 'seventh', ''];
    writeFileSync(join(ctx.cwd, 'before.txt'), lines.join('\n'));
    git('add', 'before.txt');
    git(
      '-c',
      'user.name=Orion Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'base'
    );
    git('mv', 'before.txt', 'after.txt');
    lines[1] = 'updated';
    writeFileSync(join(ctx.cwd, 'after.txt'), lines.join('\n'));
    git('add', 'after.txt');
    const llm = {
      chat: jest.fn(async (messages: Array<{ content: string }>) => {
        const fileKey = messages[1].content.match(/^  ([0-9a-f]+) after\.txt /m)?.[1];
        expect(fileKey).toBeDefined();
        return {
          model: 'fixture',
          content: JSON.stringify({
            findings: ['old', 'new'].map((side, index) => ({
              findingId: `1111111${index}`,
              priority: 'P1',
              title: `Finding on the ${side} side`,
              trigger: 'trigger',
              impact: 'impact',
              evidence: 'line two',
              fileKey,
              side,
              startLine: 2,
              endLine: 2,
            })),
          }),
        };
      }),
    } as unknown as CommandContext['llm'];

    const result = await reviewCommand!.execute({ ...ctx, llm }, 'all');

    expect(result.success).toBe(true);
    expect(result.output).toContain('Location: before.txt old:2-2');
    expect(result.output).toContain('Location: after.txt new:2-2');
  });

  test('keeps review busy and discards a model reply after cancellation', async () => {
    const { cwd } = trackedContext();
    const git = (...args: string[]) => execFileSync('git', args, { cwd });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(cwd, 'sample.txt'), 'before\n');
    git('add', 'sample.txt');
    git(
      '-c',
      'user.name=Orion Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'base'
    );
    writeFileSync(join(cwd, 'sample.txt'), 'after\n');

    let announceRequest!: (signal: AbortSignal | undefined) => void;
    const requestStarted = new Promise<AbortSignal | undefined>(
      resolve => (announceRequest = resolve)
    );
    let sendReply!: (response: { content: string; model: string }) => void;
    const reply = new Promise<{ content: string; model: string }>(resolve => (sendReply = resolve));
    const llm = {
      chat(_messages: unknown, _tools: unknown, options?: { abortSignal?: AbortSignal }) {
        announceRequest(options?.abortSignal);
        return reply;
      },
    } as unknown as CommandContext['llm'];
    const config = loadConfig({ model: 'fixture', apiKey: 'test-key' });
    const store = new Store({ config, tools: [], currentModel: 'fixture' });
    const events: AgentRuntimeEvent[] = [];
    const runInput = jest.fn(async () => undefined);
    const controller = new AgentRuntimeController({
      runtime: {
        cwd,
        version: 'test',
        config,
        store,
        llm,
        isConfigured: true,
        ensureSession: jest.fn(),
        setSession: jest.fn(),
        getSession: () => null,
        async shutdown() {},
      },
      eventSink: { emit: event => void events.push(event) },
      runner: { runInput },
      uiRenderer: 'tui',
    });

    controller.submit('/review all');
    try {
      const signal = await requestStarted;
      expect(controller.hasActiveTurn()).toBe(true);
      expect(store.getSnapshot().isProcessing).toBe(true);
      expect(controller.interrupt()).toEqual({ type: 'interrupted' });
      expect(signal?.aborted).toBe(true);
    } finally {
      sendReply({ content: '{"findings":[]}', model: 'fixture' });
      await controller.waitForIdle();
    }

    expect(controller.hasActiveTurn()).toBe(false);
    expect(store.getSnapshot().isProcessing).toBe(false);
    expect(
      events.flatMap(event => (event.type === 'processing_changed' ? [event.processing] : []))
    ).toEqual([true, false]);
    expect(JSON.stringify(events)).toContain('Review cancelled.');
    expect(JSON.stringify(events)).not.toContain('Review completed.');

    expect(controller.submit('Follow-up after review.')).toEqual({ type: 'started' });
    await controller.waitForIdle();
    expect(runInput).toHaveBeenCalledWith('Follow-up after review.', expect.anything());
  });
});

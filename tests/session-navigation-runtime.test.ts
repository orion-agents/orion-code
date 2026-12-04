import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { AgentRuntimeController } from '../src/runtime/agent-runtime-controller';
import type { AgentRuntimeEvent } from '../src/runtime/agent-runtime-protocol';
import { sessionFollowupQueueStore } from '../src/runtime/followup-queue-store';
import { createProductUiRuntime } from '../src/runtime/product-bootstrap';
import { createGoal, loadGoal, saveGoal } from '../src/services/goal-storage';
import { loadSessionMeta, loadSessionRestoreBundle } from '../src/services/session-storage';

describe('durable session navigation commands', () => {
  it('opens a clean Thread, renames it, and resumes the original history, Goal, and queue', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orion-navigation-'));
    const previousConfig = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = root;
    const requests: string[][] = [];
    const server = createServer((request, response) => {
      if (request.method !== 'POST') {
        response.setHeader('Content-Type', 'application/json');
        response.end('{"data":[]}');
        return;
      }

      let body = '';
      request.setEncoding('utf8');
      request.on('data', chunk => (body += chunk));
      request.on('end', () => {
        const input = JSON.parse(body) as {
          model: string;
          messages: Array<{ role: string; content: string }>;
        };
        requests.push(
          input.messages.filter(message => message.role === 'user').map(message => message.content)
        );
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = {
          id: 'navigation',
          model: input.model,
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: 'Fixture assistant answer' },
              finish_reason: 'stop',
            },
          ],
        };
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      });
    });

    let runtime: Awaited<ReturnType<typeof createProductUiRuntime>> | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      writeFileSync(
        join(root, 'orion.yaml'),
        JSON.stringify({
          defaultModel: 'fixture',
          providers: [
            {
              id: 'fixture',
              apiKey: 'fixture-key',
              protocol: 'openai-completions',
              baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            },
          ],
          models: [
            {
              id: 'fixture',
              provider: 'fixture',
              model: 'fixture-model',
              contextWindow: 32_768,
              maxOutputTokens: 512,
            },
          ],
        })
      );
      const owners: string[] = [];
      let rejectNextOwner = false;
      runtime = await createProductUiRuntime({
        cwd: root,
        uiRenderer: 'tui',
        onActiveSessionRuntime: (_owner, sessionId) => {
          if (rejectNextOwner) {
            rejectNextOwner = false;
            throw new Error('fixture owner activation failed');
          }
          owners.push(sessionId);
        },
      });
      const original = runtime.ensureSession();
      const goal = createGoal(original.projectPath, original.id, 'Continue the original task');
      if (!goal.ok) throw new Error(goal.message);
      expect(
        saveGoal(
          original.projectPath,
          original.id,
          { ...goal.value, status: 'paused', revision: goal.value.revision + 1 },
          goal.value.revision
        ).ok
      ).toBe(true);
      const queued = {
        id: randomUUID(),
        text: 'Original queued work',
        resolvedText: 'Original queued work',
        contextSuffix: '',
        queuedAt: Date.now(),
        revision: 1,
      };
      sessionFollowupQueueStore.replace(original, [], [queued]);
      const events: AgentRuntimeEvent[] = [];
      const controller = new AgentRuntimeController({
        runtime,
        uiRenderer: 'tui',
        echoSubmittedInput: false,
        eventSink: { emit: event => void events.push(event) },
      });

      expect(controller.submit('The marker for this thread is ORION_ORIGINAL.')).toEqual({
        type: 'started',
      });
      expect(controller.submit('/new')).toEqual({
        type: 'command_rejected_busy',
        commandId: 'builtin.session.new',
      });
      expect(controller.submit('/rename must not apply')).toEqual({
        type: 'command_rejected_busy',
        commandId: 'builtin.session.rename',
      });

      const migrations = [
        ['/clear', '/new'],
        ['/context clear --yes', '/new'],
        ['/redraw', 'Ctrl+L'],
        ['/harness explain', '/context explain'],
        ['/safety', '/doctor'],
        ['/audit source', '/skill security-check'],
        ['/tests source', '/skill test-gen'],
      ];
      for (const [input, replacement] of migrations) {
        expect(controller.submit(input)).toEqual({ type: 'command_handled' });
        expect(events.at(-1)).toMatchObject({
          type: 'status_changed',
          message: expect.stringContaining(replacement),
        });
      }
      await controller.waitForIdle();
      expect(requests).toHaveLength(1);
      expect(
        loadSessionRestoreBundle(original.id).transcriptMessages.map(message => message.content)
      ).toContain('Fixture assistant answer');

      expect(controller.getFollowupQueue()).toMatchObject([{ id: queued.id }]);
      expect(controller.submit('/new')).toEqual({ type: 'command_handled' });
      expect(controller.submit(`/resume ${original.id}`)).toEqual({
        type: 'command_rejected_busy',
        commandId: 'builtin.session.resume',
      });
      expect(controller.submit('A prompt that must not cross the session boundary')).toEqual({
        type: 'command_ignored',
      });
      await controller.waitForIdle();
      const current = runtime.getSession()!;
      expect(current.id).not.toBe(original.id);
      expect(owners).toEqual([original.id, current.id]);
      expect(controller.getFollowupQueue()).toEqual([]);
      expect(loadGoal(current.projectPath, current.id)).toMatchObject({
        ok: false,
        error: 'not_found',
      });
      expect(runtime.store.getSnapshot()).toMatchObject({
        conversationHistory: [],
        harnessState: undefined,
        currentPlan: null,
      });
      expect(events).toContainEqual({ type: 'transcript_replace', entries: [] });
      expect(events).toContainEqual({
        type: 'session_restored',
        event: {
          reason: 'new',
          sessionId: current.id,
          projectPath: current.projectPath,
          model: current.model,
          restoredMessages: 0,
          messageCount: 0,
        },
      });

      expect(controller.submit('/rename Follow-up  plan')).toEqual({ type: 'command_handled' });
      await controller.waitForIdle();
      expect(runtime.getSession()?.name).toBe('Follow-up  plan');
      expect(loadSessionMeta(current.id)?.name).toBe('Follow-up  plan');
      expect(loadSessionMeta(original.id)?.name).toBeUndefined();
      controller.submit('Only the second thread contains ORION_NEW.');
      await controller.waitForIdle();
      expect(requests[1].join(' ')).toContain('ORION_NEW');
      expect(requests[1].join(' ')).not.toContain('ORION_ORIGINAL');

      controller.submit(`/resume ${original.id}`);
      await controller.waitForIdle();
      expect(owners).toEqual([original.id, current.id, original.id]);
      expect(runtime.getSession()?.id).toBe(original.id);
      expect(loadGoal(original.projectPath, original.id)).toMatchObject({
        ok: true,
        value: { goalId: goal.value.goalId, status: 'paused' },
      });
      expect(controller.getFollowupQueue()).toMatchObject([{ id: queued.id }]);
      controller.submit('State which thread marker you received.');
      await controller.waitForIdle();
      expect(requests[2].join(' ')).toContain('ORION_ORIGINAL');
      expect(requests[2].join(' ')).not.toContain('ORION_NEW');

      controller.submit('/new');
      await controller.waitForIdle();
      const empty = runtime.getSession()!;
      controller.submit(`/resume ${original.id}`);
      await controller.waitForIdle();
      const previousHistory = runtime.store.getSnapshot().conversationHistory;
      expect(previousHistory.length).toBeGreaterThan(0);
      for (const input of ['/new', `/resume ${empty.id}`]) {
        rejectNextOwner = true;
        const eventCursor = events.length;
        expect(controller.submit(input)).toEqual({ type: 'command_handled' });
        await controller.waitForIdle();
        expect(runtime.getSession()?.id).toBe(original.id);
        expect(owners.at(-1)).toBe(original.id);
        expect(runtime.store.getSnapshot().conversationHistory).toEqual(previousHistory);
        expect(controller.getFollowupQueue()).toMatchObject([{ id: queued.id }]);
        const emitted = events.slice(eventCursor);
        expect(emitted).toContainEqual(
          expect.objectContaining({
            type: 'transcript_append',
            entry: expect.objectContaining({
              role: 'error',
              content: expect.stringContaining('fixture owner activation failed'),
            }),
          })
        );
        expect(
          emitted.some(
            event =>
              event.type === 'transcript_replace' ||
              event.type === 'transcript_clear' ||
              event.type === 'session_restored'
          )
        ).toBe(false);
      }
      controller.submit(`/resume ${empty.id}`);
      await controller.waitForIdle();
      expect(runtime.getSession()?.id).toBe(empty.id);
      expect(runtime.store.getSnapshot()).toMatchObject({
        conversationHistory: [],
        harnessState: undefined,
        lastLoopStats: undefined,
        currentPlan: null,
      });
      expect(requests).toHaveLength(3);
    } finally {
      await runtime?.shutdown();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (previousConfig === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
      else process.env.ORION_CODE_CONFIG_DIR = previousConfig;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

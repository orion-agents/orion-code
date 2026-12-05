import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { Store } from '../src/framework/store';
import { AgentRuntimeController } from '../src/runtime/agent-runtime-controller';
import type { AgentRuntimeEvent } from '../src/runtime/agent-runtime-protocol';
import type { AgentRuntimeRunnerV1 } from '../src/runtime/agent-runtime-runner';
import { sessionFollowupQueueStore } from '../src/runtime/followup-queue-store';
import { ThreadEventStore } from '../src/runtime/thread-event-store';
import { ThreadRuntimeV1 } from '../src/runtime/thread-runtime';
import { ThreadUiAdapterV1 } from '../src/runtime/thread-ui-adapter';
import { loadConfig } from '../src/services/config';
import { createSession, deleteSession, type SessionMeta } from '../src/services/session-storage';

const resumeQueue = { type: 'manage_followup_queue', action: 'resume' } as const;
const clearQueue = { type: 'manage_followup_queue', action: 'clear' } as const;

describe('durable follow-up queue', () => {
  let root: string;
  let project: string;
  let previousConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orion-followup-recovery-'));
    project = join(root, 'project');
    mkdirSync(project);
    previousConfigDir = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = join(root, 'config');
  });

  afterEach(() => {
    if (previousConfigDir === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = previousConfigDir;
    rmSync(root, { recursive: true, force: true });
  });

  function controllerFor(
    session: SessionMeta,
    runner: AgentRuntimeRunnerV1,
    events: AgentRuntimeEvent[] = []
  ): AgentRuntimeController {
    const config = loadConfig({ apiKey: 'test-key', model: 'test-model' });
    return new AgentRuntimeController({
      runner,
      eventSink: { emit: event => void events.push(event) },
      runtime: {
        cwd: project,
        version: 'test',
        config,
        store: new Store({ config, tools: [], currentModel: 'test-model' }),
        llm: null,
        followupQueueStore: sessionFollowupQueueStore,
        isConfigured: true,
        ensureSession: () => session,
        getSession: () => session,
        setSession: () => undefined,
        shutdown: async () => undefined,
      },
    });
  }

  test('recovers accepted compact follow-ups with edits and runs only the explicitly resumed queue', async () => {
    const session = createSession(project, 'test-model', {});
    let releaseCompact!: () => void;
    let enteredCompact!: () => void;
    const entered = new Promise<void>(resolve => (enteredCompact = resolve));
    const holdCompact = new Promise<void>(resolve => (releaseCompact = resolve));
    const firstRunner: AgentRuntimeRunnerV1 = {
      compact: async () => {
        enteredCompact();
        await holdCompact;
        return { status: 'interrupted', turnId: randomUUID() };
      },
      runInput: jest.fn(async () => undefined),
    };
    const first = controllerFor(session, firstRunner);
    expect(first.submit('/compact')).toEqual({ type: 'command_handled' });
    await entered;
    const accepted = first.handle({
      type: 'queue_followup',
      text: '继续？',
      resolvedText: '继续？\nContext: README.md',
    });
    expect(accepted.type).toBe('followup_queued');
    if (accepted.type !== 'followup_queued') throw new Error('Follow-up was rejected');
    first.editFollowupQueueItem(accepted.itemId, 1, '继续测试');
    expect(first.handle({ type: 'queue_followup', text: 'Then summarize' }).type).toBe(
      'followup_queued'
    );
    releaseCompact();
    await first.waitForIdle();
    expect(firstRunner.runInput).not.toHaveBeenCalled();

    const run = jest.fn<
      ReturnType<AgentRuntimeRunnerV1['runInput']>,
      Parameters<AgentRuntimeRunnerV1['runInput']>
    >(async (_input, options) => options?.followup?.onAdmitted());
    const events: AgentRuntimeEvent[] = [];
    const recovered = controllerFor(session, { runInput: run }, events);
    expect(recovered.getFollowupQueue()).toEqual([
      expect.objectContaining({ id: accepted.itemId, text: '继续测试', revision: 2 }),
      expect.objectContaining({ text: 'Then summarize', revision: 1 }),
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'transcript_append',
        entry: expect.objectContaining({ content: expect.stringContaining('/queue resume') }),
      })
    );
    expect(
      controllerFor(createSession(project, 'test-model', {}), { runInput: run }).getFollowupQueue()
    ).toEqual([]);

    recovered.submit('hello as a separate turn');
    await recovered.waitForIdle();
    expect(run.mock.calls.map(([input]) => input)).toEqual(['hello as a separate turn']);

    expect(recovered.handle(resumeQueue)).toEqual({ type: 'started' });
    await recovered.waitForIdle();
    expect(run.mock.calls.map(([input]) => input)).toEqual([
      'hello as a separate turn',
      '继续测试\nContext: README.md',
      'Then summarize',
    ]);
    expect(run.mock.calls[1][1]?.followup?.id).toBe(accepted.itemId);
    expect(controllerFor(session, { runInput: run }).getFollowupQueue()).toEqual([]);
  });

  test('clears the durable queue on explicit request and prevents deleted sessions from recreating it', () => {
    const session = createSession(project, 'test-model', {});
    const pending = {
      id: randomUUID(),
      text: 'not now',
      resolvedText: 'not now',
      contextSuffix: '',
      revision: 1,
      queuedAt: Date.now(),
    };
    sessionFollowupQueueStore.replace(session, [], [pending]);
    expect(() => sessionFollowupQueueStore.replace(session, [], [pending])).toThrow(
      'changed in another process'
    );
    const runner = { runInput: jest.fn(async () => undefined) };
    const controller = controllerFor(session, runner);
    expect(controller.handle(clearQueue).type).toBe('followup_queue_changed');
    expect(controllerFor(session, runner).getFollowupQueue()).toEqual([]);
    expect(runner.runInput).not.toHaveBeenCalled();
    expect(deleteSession(session.id)).toBe(true);
    expect(() => sessionFollowupQueueStore.replace(session, [], [pending])).toThrow(
      'no longer exists'
    );
  });

  test.each(['edit', 'move', 'remove'] as const)(
    'reselects the pending queue after a concurrent %s just before durable admission',
    async action => {
      const session = createSession(project, 'test-model', {});
      const store = new ThreadEventStore(join(root, 'thread'), randomUUID());
      const executed: string[] = [];
      const runtime = new ThreadRuntimeV1({
        store,
        runner: {
          run: async request => {
            executed.push(request.input);
            return { status: 'completed' };
          },
        },
      });
      const events: AgentRuntimeEvent[] = [];
      const adapter = new ThreadUiAdapterV1({ runtime, eventSink: { emit: () => undefined } });
      let enterInitial!: () => void;
      let releaseInitial!: () => void;
      let enterPending!: () => void;
      let releasePending!: () => void;
      const initialStarted = new Promise<void>(done => (enterInitial = done));
      const holdInitial = new Promise<void>(done => (releaseInitial = done));
      const pendingSelected = new Promise<void>(done => (enterPending = done));
      const holdPending = new Promise<void>(done => (releasePending = done));
      let firstSelection = true;
      const controller = controllerFor(
        session,
        {
          runInput: (input, options) => adapter.runInput(input, options),
          runRequest: async (request, options) => {
            if (!options?.followup) {
              enterInitial();
              await holdInitial;
            } else if (firstSelection) {
              firstSelection = false;
              enterPending();
              await holdPending;
            }
            await adapter.runRequest(request, options);
          },
        },
        events
      );
      try {
        expect(controller.submit('initial')).toEqual({ type: 'started' });
        await initialStarted;
        controller.handle({ type: 'queue_followup', text: 'old first' });
        controller.handle({ type: 'queue_followup', text: 'second' });
        const [first] = controller.getFollowupQueue();
        releaseInitial();
        await pendingSelected;
        if (action === 'edit')
          controller.editFollowupQueueItem(first.id, first.revision, 'edited first');
        if (action === 'move') controller.moveFollowupQueueItem(first.id, first.revision, 1);
        if (action === 'remove') controller.removeFollowupQueueItem(first.id, first.revision);
        releasePending();
        await controller.waitForIdle();
        const expected = {
          edit: ['initial', 'edited first', 'second'],
          move: ['initial', 'second', 'old first'],
          remove: ['initial', 'second'],
        }[action];
        expect(executed).toEqual(expected);
        expect(
          store.replay(0).events.filter(event => event.payload.type === 'turn.started')
        ).toHaveLength(expected.length);
        expect(sessionFollowupQueueStore.load(session)).toEqual([]);
        expect(events).not.toContainEqual(
          expect.objectContaining({
            type: 'transcript_append',
            entry: expect.objectContaining({ role: 'error' }),
          })
        );
      } finally {
        releaseInitial();
        releasePending();
        adapter.close();
      }
    }
  );

  test('does not execute the same user input after a crash following durable admission', async () => {
    const storeRoot = join(root, 'thread');
    const threadId = randomUUID();
    const turnId = randomUUID();
    const preCrash = new ThreadRuntimeV1({
      store: new ThreadEventStore(storeRoot, threadId),
      runner: { run: () => new Promise(() => undefined) },
    });
    expect(preCrash.startPendingFollowup(turnId, 'run the tests', 'build')).toEqual({
      status: 'started',
      turnId,
    });
    expect(preCrash.getProjection().turns[turnId]?.status).toBe('active');
    // Simulate restart before the controller could acknowledge durable admission.
    preCrash.close('fixture stops using the old runtime');
    const store = new ThreadEventStore(storeRoot, threadId);
    const run = jest.fn(async () => ({ status: 'completed' as const }));
    const recovered = new ThreadRuntimeV1({ store, runner: { run } });
    const adapter = new ThreadUiAdapterV1({
      runtime: recovered,
      eventSink: { emit: () => undefined },
    });
    const onAdmitted = jest.fn();
    try {
      expect(recovered.getProjection().turns[turnId]?.status).toBe('interrupted');
      await adapter.runInput('run the tests', {
        followup: { id: turnId, sessionId: randomUUID(), isPending: () => true, onAdmitted },
      });
      expect(onAdmitted).toHaveBeenCalledTimes(1);
      expect(run).not.toHaveBeenCalled();
      expect(
        store
          .replay(0)
          .events.filter(event => event.turnId === turnId && event.payload.type === 'turn.started')
      ).toHaveLength(1);
    } finally {
      adapter.close();
    }
  });
});

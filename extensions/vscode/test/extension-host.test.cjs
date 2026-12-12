const assert = require('node:assert/strict');
const { mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

function source(vscode, transport) {
  const load = Module._load;
  Module._load = function (name, ...args) {
    if (name === 'vscode') return vscode;
    if (name === './transport') return transport;
    return load.call(this, name, ...args);
  };
  try {
    const entry = require.resolve('../src/extension.js');
    delete require.cache[entry];
    return require(entry);
  } finally {
    Module._load = load;
  }
}

function uri(scheme, fsPath, query = '') {
  return {
    scheme, fsPath, query,
    toString: () => scheme + ':' + fsPath + '?' + query,
    with: patch => uri(scheme, fsPath, patch.query),
  };
}

test('hosts workspace drafts, suppresses duplicate sends, keeps failed switches, and opens read-only diffs', { timeout: 5000 }, async t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'orion-editor-host-')));
  const file = path.join(root, 'proof.txt');
  writeFileSync(file, 'test marker');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = { uri: uri('file', root), name: 'fixture' };
  const workspaceData = new Map();
  const commands = new Map();
  const active = [];
  const sessions = new Map();
  const frames = [];
  const noop = () => ({ dispose() {} });
  let provider;
  let diffProvider;
  let editorCommand;
  let nextPick;
  let broken;
  let sequence = 0;
  let prompts = 0;
  let finishBackground;
  let finishQueuedSteer;
  let permissionResult;
  const submitted = [];
  const configOptions = [
    { id: 'model', currentValue: 'model-one', type: 'select', options: [{ value: 'model-two', name: 'Model two' }] },
    { id: 'permission', currentValue: 'allow', type: 'select', options: [{ value: 'deny', name: 'Read only' }] },
  ];
  const vscode = {
    Uri: {
      joinPath: (origin, ...parts) => uri('file', path.join(origin.fsPath, ...parts)), file: file => uri('file', file),
      from: value => uri(value.scheme, value.path, value.query),
    },
    env: {},
    commands: {
      registerCommand(name, handler) { commands.set(name, handler); return noop(); },
      async executeCommand(name, ...args) { editorCommand = { name, args }; },
    },
    window: {
      createOutputChannel: () => ({ append() {}, appendLine() {}, dispose() {} }),
      registerWebviewViewProvider(_id, value) { provider = value; return noop(); },
      onDidChangeActiveTextEditor: noop,
      async showQuickPick(items) { return items.find(item => item.id === nextPick); },
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [folder],
      getWorkspaceFolder: () => folder,
      getConfiguration: () => ({ get: () => '' }),
      registerTextDocumentContentProvider(_id, value) { diffProvider = value; return noop(); },
      onDidCloseTextDocument: noop,
      onDidChangeWorkspaceFolders: noop,
    },
  };
  const transport = {
    launchCommand: () => ({}),
    async connect(options) {
      const wire = { close: false, options };
      active.push(wire);
      return {
        dispose() { wire.close = true; },
        supportsSteer: true,
        agent: {
          async notify(method) { assert.equal(method, 'session/cancel'); },
          async request(method, params) {
            if (method === 'session/set_config_option') {
              return { configOptions: configOptions.map(option =>
                option.id === params.configId ? { ...option, currentValue: params.value } : option
              ) };
            }
            if (method === '_orion/steer') {
              assert.equal(params.turnId, 'live-' + prompts);
              if (params.text === 'Later one') throw new Error('Fixture rejected steer');
              submitted.push([params.sessionId, params.text]);
              if (params.text === 'Promote this') {
                await new Promise(resolve => { finishQueuedSteer = resolve; });
              }
              return {};
            }
            if (method === 'session/new') {
              const sessionId = 'test-' + ++sequence;
              sessions.set(sessionId, []);
              return { sessionId, configOptions, _meta: { orion: { model: 'actual-model' } } };
            }
            if (method === 'session/load') {
              if (params.sessionId === broken) throw new Error('Cannot load this conversation');
              for (const update of sessions.get(params.sessionId)) options.onUpdate({ sessionId: params.sessionId, update });
              return {};
            }
            assert.equal(method, 'session/prompt');
            prompts++;
            if (params.prompt[0].text === 'Unconfirmed request') {
              options.onClose(new Error('Fixture disconnected'));
              throw new Error('Fixture disconnected');
            }
            const question = {
              sessionUpdate: 'user_message_chunk', messageId: 'user-' + prompts, content: params.prompt[0],
              _meta: { orion: { promptAccepted: true, turnId: 'live-' + prompts } },
            };
            const answer = {
              sessionUpdate: 'agent_message_chunk', messageId: 'agent-' + prompts,
              content: { type: 'text', text: 'Answer ' + prompts },
            };
            const edit = {
              sessionUpdate: 'tool_call_update', toolCallId: 'edit-' + prompts, title: 'Edit proof.txt',
              status: 'completed', content: [{ type: 'diff', path: file, oldText: 'before', newText: 'after' }],
            };
            submitted.push([params.sessionId, params.prompt[0].text]);
            if (params.prompt[0].text === 'Ask for permission') {
              options.onUpdate({ sessionId: params.sessionId, update: question });
              permissionResult = await options.onPermission({
                sessionId: params.sessionId,
                toolCall: { toolCallId: 'approval-' + prompts, title: 'Edit proof.txt' },
                options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
              });
              return { stopReason: permissionResult.outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn' };
            }
            if (params.prompt[0].text === 'Slow response') {
              await new Promise(resolve => { finishBackground = resolve; });
            } else {
              for (const update of [question, answer, edit]) options.onUpdate({ sessionId: params.sessionId, update });
            }
            sessions.get(params.sessionId).push(question, answer);
            return { stopReason: 'end_turn' };
          },
        },
      };
    },
  };
  const context = {
    extensionUri: uri('file', root), subscriptions: [],
    workspaceState: { get: key => workspaceData.get(key), async update(key, value) { workspaceData.set(key, value); } },
  };
  source(vscode, transport).activate(context);
  t.after(() => provider.dispose());
  const view = {
    webview: {
      cspSource: 'https://local.test', asWebviewUri: value => value.fsPath,
      async postMessage(value) { frames.push(value); },
      onDidReceiveMessage: noop,
    },
    onDidDispose: noop,
  };
  provider.resolveWebviewView(view);
  await provider.receive({ type: 'ready' });
  const request = key => ({ type: 'send', text: 'Read the file', key, requestId: 'send-1' });
  await provider.receive(request(provider.draftKey()));
  const first = provider.state.id;
  assert.equal(provider.draft().text, '');
  const [turn] = provider.state.transcript.turns;
  assert.equal(turn.text, 'Read the file');
  assert.equal(turn.items.length, 2);
  await provider.receive(request(provider.draftKey()));
  assert.equal(prompts, 1);
  const [change] = provider.state.transcript.changes(turn);
  await provider.openDiff(turn.id, change.id);
  assert.equal(editorCommand.name, 'vscode.diff');
  assert.deepEqual(editorCommand.args.slice(0, 2).map(diffProvider.provideTextDocumentContent), ['before', 'after']);

  await provider.receive({ type: 'draft', key: provider.draftKey(), text: 'First draft' });
  await provider.attach(folder, uri('file', file), 'Selected text', { line: 0, character: 0 }, ':1');
  await commands.get('orion.newSession')();
  const second = provider.state.id;
  assert.notEqual(second, first);
  assert.deepEqual(provider.draft().refs, []);
  await provider.receive({ type: 'draft', key: provider.draftKey(), text: 'Second draft' });
  nextPick = broken = first;
  await commands.get('orion.resumeSession')();
  assert.equal(provider.state.id, second);
  assert.equal(provider.draft().text, 'Second draft');
  assert.equal(active[1].close, false);
  assert.match(frames.at(-1).message, /Cannot load/);
  broken = undefined;
  await commands.get('orion.resumeSession')();
  assert.equal(provider.state.id, first);
  assert.equal(provider.draft().text, 'First draft');
  assert.equal(provider.draft().refs[0].label, 'proof.txt:1');
  assert.equal(provider.state.transcript.turns[0].text, 'Read the file');
  assert.equal(active[1].close, true);

  await provider.receive({ type: 'removeContext', key: provider.draftKey(), id: provider.draft().refs[0].id });

  // The user sees the slow question before either startup or an ACP acknowledgement.
  const sendText = (text, id, steer = false) =>
    provider.receive({ type: 'send', text, key: provider.draftKey(), requestId: id, steer });
  const slow = sendText('Slow response', 'slow');
  assert.equal(provider.state.transcript.turns.at(-1).text, 'Slow response');
  assert.equal(provider.state.transcript.turns.at(-1).status, 'sending');
  assert.equal(provider.draft().text, '');
  assert.equal(frames.at(-1).hasActiveTurn, true);
  assert.equal(frames.at(-1).steerTurnId, undefined);
  for (let i = 0; i < 100 && !finishBackground && provider.state.turn; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(typeof finishBackground, 'function', frames.at(-1)?.message);
  const background = provider.state;
  const wire = active.at(-1);
  wire.options.onUpdate({
    sessionId: first,
    update: { sessionUpdate: 'user_message_chunk', _meta: { orion: { promptAccepted: true, turnId: 'live-' + prompts } } },
  });
  await sendText('Append now', 'steer', true);
  assert.equal(frames.at(-1).steerTurnId, 'live-' + prompts);
  assert.equal(background.transcript.turns.at(-1).items.at(-1).text, 'Append now');
  await sendText('Later one', 'queue-one');
  await sendText('Remove this', 'queue-removed');
  await sendText('Promote this', 'queue-promote');
  await sendText('Later two', 'queue-two');
  await provider.receive({ type: 'removeQueued', key: provider.draftKey(), id: 'queue-removed' });
  const promote = { type: 'steerQueued', key: provider.draftKey(), id: 'queue-promote', turnId: 'live-' + prompts };
  await provider.receive({ ...promote, turnId: 'old-turn' });
  assert.equal(finishQueuedSteer, undefined);
  await provider.receive({ ...promote, id: 'queue-one' });
  assert.match(frames.at(-1).message, /Your message is queued/);
  assert.deepEqual(background.queue.map(job => job.id), ['queue-one', 'queue-promote', 'queue-two']);

  const promotion = provider.receive(promote);
  await provider.receive(promote);
  await provider.receive({ type: 'removeQueued', key: promote.key, id: promote.id });
  assert.equal(frames.at(-1).queue.find(job => job.id === promote.id).delivery, 'steering');
  await provider.receive({ type: 'startQueueEdit', key: promote.key, id: 'queue-two' });
  assert.equal(frames.at(-1).queueEdit.text, 'Later two');
  await provider.receive({ type: 'saveQueueEdit', key: promote.key, id: 'queue-two', text: 'Later two revised' });
  nextPick = second;
  await commands.get('orion.resumeSession')();
  assert.equal(provider.state.id, second);
  assert.equal(frames.at(-1).hasActiveTurn, false);
  assert.equal(frames.at(-1).steerTurnId, undefined);
  assert.equal(wire.close, false);
  assert.equal(background.queue.length, 3);
  finishBackground();
  await slow;
  assert.equal(background.turn, undefined);
  assert.equal(background.queue.length, 3);
  finishQueuedSteer();
  await promotion;
  for (let i = 0; i < 100 && (background.turn || background.queue.length); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(background.turn, undefined);
  assert.deepEqual(submitted.slice(-5), [
    [first, 'Slow response'], [first, 'Append now'], [first, 'Promote this'],
    [first, 'Later one'], [first, 'Later two revised'],
  ]);
  assert.equal(provider.draft().text, 'Second draft');
  assert.equal(wire.close, true);
  await commands.get('orion.newSession')();
  nextPick = 'model-two';
  await provider.receive({ type: 'configure', id: 'model', value: 'model-two', key: provider.draftKey() });
  assert.equal(provider.state.model, 'model-two');
  nextPick = 'deny';
  await provider.receive({ type: 'configure', id: 'permission', value: 'deny', key: provider.draftKey() });
  assert.equal(provider.state.configOptions.find(row => row.id === 'permission').currentValue, 'deny');
  await provider.receive({ type: 'configure', id: 'permission', value: 'unknown', key: provider.draftKey() });
  assert.equal(provider.state.configOptions.find(row => row.id === 'permission').currentValue, 'deny');

  async function waitApproval() {
    for (let i = 0; i < 100; i++) {
      const approval = frames.at(-1)?.approvals?.[0];
      if (approval) return approval;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Permission request did not reach the chat view');
  }
  const approvalKey = provider.draftKey();
  const approvalSession = provider.state.id;
  const needsApproval = sendText('Ask for permission', 'ask-1');
  const approval = await waitApproval();
  await provider.receive({ type: 'approval', key: approvalKey, id: approval.id, optionId: 'unknown' });
  assert.equal(provider.state.approvals.size, 1);
  await provider.receive({ type: 'resumeSession', key: approvalKey, id: second });
  assert.equal(provider.state.id, second);
  assert.equal(frames.at(-1).recent.find(row => row.id === approvalSession).status, 'Needs approval');
  await provider.receive({ type: 'approval', key: approvalKey, id: approval.id, optionId: 'allow' });
  assert.equal(permissionResult, undefined);
  await provider.receive({ type: 'resumeSession', key: provider.draftKey(), id: approvalSession });
  await provider.receive({ type: 'approval', key: approvalKey, id: approval.id, optionId: 'allow' });
  await needsApproval;
  assert.deepEqual(permissionResult, { outcome: { outcome: 'selected', optionId: 'allow' } });
  const needsCancel = sendText('Ask for permission', 'ask-2');
  await waitApproval();
  await provider.receive({ type: 'cancel', key: provider.draftKey() });
  await needsCancel;
  assert.deepEqual(permissionResult, { outcome: { outcome: 'cancelled' } });

  const beforeRecovery = provider.state.id;
  await sendText('Unconfirmed request', 'unconfirmed');
  assert.equal(provider.state.uncertain, true);
  await provider.receive({ type: 'recover', key: provider.draftKey() });
  assert.equal(provider.state.id, beforeRecovery);
  assert.equal(provider.state.uncertain, false);
  await provider.receive({ type: 'restoreUnconfirmed', key: provider.draftKey() });
  assert.equal(provider.draft().text, 'Unconfirmed request');
  assert.equal(provider.state.recoveryDraft, undefined);

  await commands.get('orion.newSession')();
  const restartId = provider.state.id;
  finishBackground = undefined;
  const initialTurn = sendText('Slow response', 'restart-initial');
  async function waitUntil(condition) {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(condition());
  }
  await waitUntil(() => finishBackground);
  const releaseInitial = finishBackground;
  await sendText('Slow response', 'restart-dispatched');
  await sendText('Pending initial text', 'restart-pending');
  const pending = { key: provider.draftKey(), id: 'restart-pending' };
  await provider.receive({ ...pending, type: 'startQueueEdit' });
  releaseInitial();
  await initialTurn;
  assert.equal(finishBackground, releaseInitial);
  await provider.receive({ ...pending, type: 'saveQueueEdit', text: 'Pending revised text' });
  await waitUntil(() => finishBackground !== releaseInitial);
  const releaseDispatched = finishBackground;
  assert.equal(provider.state.queue[0].delivery, 'sending');
  const countBeforeRestart = submitted.length;
  provider.dispose();

  broken = restartId;
  source(vscode, transport).activate(context);
  provider.resolveWebviewView(view);
  await provider.receive({ type: 'ready' });
  releaseDispatched();
  assert.equal(provider.state.id, restartId);
  assert.match(frames.at(-1).message, /Cannot load/);
  assert.equal(frames.at(-1).queuePaused, true);
  assert.deepEqual(frames.at(-1).queue, [
    { id: 'restart-dispatched', text: 'Slow response', delivery: 'unconfirmed' },
    { id: 'restart-pending', text: 'Pending revised text', delivery: undefined },
  ]);
  const key = provider.draftKey();
  broken = undefined;
  await provider.receive({ type: 'resumeSession', key, id: restartId });
  await provider.receive({ type: 'resumeQueue', key });
  assert.equal(submitted.length, countBeforeRestart);
  await provider.receive({ type: 'removeQueued', id: 'restart-dispatched', key });
  assert.equal(frames.at(-1).queuePaused, true);
  await provider.receive({ type: 'resumeQueue', key });
  await waitUntil(() => !provider.state.queue.length && !provider.state.turn);
  assert.deepEqual(submitted.slice(countBeforeRestart), [[restartId, 'Pending revised text']]);
});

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

test('hosts workspace drafts, suppresses duplicate sends, keeps failed switches, and opens read-only diffs', async t => {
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
        agent: {
          async request(method, params) {
            if (method === 'session/new') {
              const sessionId = 'test-' + ++sequence;
              sessions.set(sessionId, []);
              return { sessionId, _meta: { orion: { model: 'actual-model' } } };
            }
            if (method === 'session/load') {
              if (params.sessionId === broken) throw new Error('Cannot load this conversation');
              for (const update of sessions.get(params.sessionId)) options.onUpdate({ sessionId: params.sessionId, update });
              return {};
            }
            assert.equal(method, 'session/prompt');
            prompts++;
            const question = {
              sessionUpdate: 'user_message_chunk', messageId: 'user-' + prompts, content: params.prompt[0],
              _meta: { orion: { promptAccepted: true } },
            };
            const answer = {
              sessionUpdate: 'agent_message_chunk', messageId: 'agent-' + prompts,
              content: { type: 'text', text: 'Answer ' + prompts },
            };
            const edit = {
              sessionUpdate: 'tool_call_update', toolCallId: 'edit-' + prompts, title: 'Edit proof.txt',
              status: 'completed', content: [{ type: 'diff', path: file, oldText: 'before', newText: 'after' }],
            };
            sessions.get(params.sessionId).push(question, answer);
            for (const update of [question, answer, edit]) options.onUpdate({ sessionId: params.sessionId, update });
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
  provider.resolveWebviewView({
    webview: {
      cspSource: 'https://local.test', asWebviewUri: value => value.fsPath,
      async postMessage(value) { frames.push(value); },
      onDidReceiveMessage: noop,
    },
    onDidDispose: noop,
  });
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
});

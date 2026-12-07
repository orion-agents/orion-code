const vscode = require('vscode');
const path = require('node:path');
const { realpath } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { connect, launchCommand } = require('./transport');
const { Transcript, relativeFile } = require('./transcript');
const { chatHtml } = require('./html');

const cancelled = { outcome: { outcome: 'cancelled' } };
const MAX_PROMPT = 64000;
const MAX_CONTEXT = 32000;
const UNTITLED = 'new';
const DIFF_SCHEME = 'orion-review';
const SELECT_FOLDER = 'Choose a local folder to start a conversation.';
const keyFor = folder => folder.uri.toString();
const blank = () => ({ text: '', refs: [] });
const titleFor = text => text.trim().replace(/\s+/g, ' ').slice(0, 72);

class OrionChat {
  constructor(context, output) {
    this.context = context;
    this.output = output;
    this.records = new Map();
    this.snapshots = new Map();
    this.submitted = new Set();
    this.state = { transcript: new Transcript() };
    this.looseDraft = blank();
    this.phase = 'idle';
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: ['media', 'dist'].map(dir => vscode.Uri.joinPath(this.context.extensionUri, dir)),
    };
    const messages = view.webview.onDidReceiveMessage(message => this.receive(message));
    view.onDidDispose(() => {
      messages.dispose();
      if (this.view === view) this.view = undefined;
    });
    view.webview.html = chatHtml(view.webview, this.context.extensionUri);
  }

  async receive(message) {
    if (!message || typeof message !== 'object') return;
    try {
      switch (message.type) {
        case 'ready':
          this.render(true, true);
          if (!this.initialized) {
            this.initialized = true;
            await this.restoreInitial();
          }
          break;
        case 'draft':
          if (this.isCurrentDraft(message.key) && this.validText(message.text)) {
            this.saveDraft({ ...this.draft(), text: message.text });
          }
          break;
        case 'send':
          if (this.busy || !this.isCurrentDraft(message.key) || !this.validText(message.text) ||
              typeof message.requestId !== 'string' || message.requestId.length > 100 ||
              this.submitted.has(message.requestId)) return;
          this.submitted.add(message.requestId);
          if (this.submitted.size > 32) this.submitted.delete(this.submitted.values().next().value);
          this.saveDraft({ ...this.draft(), text: message.text });
          await this.run(() => this.send());
          break;
        case 'cancel':
          await this.cancel();
          break;
        case 'context':
          await this.pickContext();
          break;
        case 'removeContext':
          if (this.isCurrentDraft(message.key)) {
            this.saveDraft({ ...this.draft(), refs: this.draft().refs.filter(ref => ref.id !== message.id) });
            this.render(false, true);
          }
          break;
        case 'openRef':
          await this.openRef(message);
          break;
        case 'openLink':
          await this.openLink(message.href);
          break;
        case 'diff':
          await this.openDiff(message.turn, message.change);
          break;
        case 'setup':
          await this.setup();
          break;
        case 'history':
          await this.history();
          break;
      }
    } catch (error) {
      this.report(error);
    }
  }

  validText(text) {
    return typeof text === 'string' && text.length <= MAX_PROMPT;
  }

  record(folder) {
    const key = keyFor(folder);
    if (!this.records.has(key)) {
      const saved = this.context.workspaceState.get('orion.chat:' + key);
      const legacy = this.context.workspaceState.get('orion.session:' + key);
      const recent = legacy ? [{ id: legacy, title: 'Previous conversation', updated: 0 }] : [];
      this.records.set(key, saved || { drafts: {}, recent });
    }
    return this.records.get(key);
  }

  persist(folder) {
    this.store('orion.chat:' + keyFor(folder), this.record(folder));
  }

  store(key, value) {
    void this.context.workspaceState.update(key, value).then(undefined, error => {
      this.output.appendLine(String(error?.message || error));
    });
  }

  draftKey(state = this.state) {
    return state.folder ? keyFor(state.folder) + '#' + (state.id || UNTITLED) : 'unbound';
  }

  isCurrentDraft(key) {
    return key === this.draftKey();
  }

  draft(state = this.state) {
    return state.folder ? this.record(state.folder).drafts[state.id || UNTITLED] || blank() : this.looseDraft;
  }

  saveDraft(value, state = this.state) {
    if (!state.folder) {
      this.looseDraft = value;
      return;
    }
    const drafts = this.record(state.folder).drafts;
    const id = state.id || UNTITLED;
    if (value.text || value.refs.length) drafts[id] = value;
    else delete drafts[id];
    this.persist(state.folder);
  }

  remember(state, prompt) {
    const record = this.record(state.folder);
    const old = record.recent.find(row => row.id === state.id);
    const row = {
      id: state.id,
      title: old?.title || titleFor(prompt || '') || 'New conversation',
      preview: prompt ? prompt.trim().replace(/\s+/g, ' ').slice(0, 120) : old?.preview,
      updated: Date.now(),
    };
    if (prompt && row.title === 'New conversation') row.title = titleFor(prompt);
    const recent = [row, ...record.recent.filter(item => item.id !== state.id)].slice(0, 30);
    for (const stale of record.recent.slice(29)) {
      if (!recent.some(item => item.id === stale.id)) delete record.drafts[stale.id];
    }
    record.recent = recent;
    this.persist(state.folder);
    this.store('orion.active-folder', keyFor(state.folder));
  }

  render(full = false, includeDraft = false) {
    if (!this.view) return;
    const { state } = this;
    const last = state.transcript.turns.at(-1);
    const activeTool = this.turn && last?.items.find(item => item.status === 'pending' || item.status === 'in_progress');
    const message = this.notice || (
      this.phase === 'connecting' ? 'Connecting to Orion…' :
      this.phase === 'stopping' ? 'Stopping…' :
      this.phase === 'running' ? (
        last?.items.some(item => item.awaitingApproval) ? 'Waiting for approval…' :
        activeTool ? 'Running tools…' : 'Orion is working…'
      ) : ''
    );
    void this.view.webview.postMessage({
      type: 'view',
      full,
      title: state.id ? this.record(state.folder).recent.find(row => row.id === state.id)?.title : undefined,
      folder: state.folder?.name,
      model: state.model,
      phase: this.phase,
      message,
      busy: Boolean(this.busy),
      needsSetup: this.needsSetup,
      turns: state.transcript.read(full),
      draft: includeDraft || full ? this.draftView() : undefined,
    });
  }

  draftView() {
    const { text, refs } = this.draft();
    return { key: this.draftKey(), text, refs: refs.map(({ id, label }) => ({ id, label })) };
  }

  scheduleRender() {
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      this.render();
    }, 40);
  }

  folders() {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before starting Orion.');
    if (vscode.env.remoteName) throw new Error('Open a local desktop workspace to use Orion.');
    return vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === 'file') || [];
  }

  async pickFolder(preferCurrent = true) {
    const folders = this.folders();
    if (!folders.length) throw new Error(SELECT_FOLDER);
    return (preferCurrent && folders.find(folder => this.state.folder && keyFor(folder) === keyFor(this.state.folder))) ||
      (folders.length === 1 ? folders[0] : vscode.window.showWorkspaceFolderPick({
        placeHolder: 'Select a local folder for Orion Code',
      }));
  }

  async restoreInitial() {
    if (!vscode.workspace.isTrusted || vscode.env.remoteName || this.state.folder) return;
    const folders = this.folders();
    const savedFolder = this.context.workspaceState.get('orion.active-folder');
    const folder = folders.find(candidate => keyFor(candidate) === savedFolder) ?? (
      folders.length === 1 ? folders[0] : undefined
    );
    if (!folder) return;
    this.state = { folder, transcript: new Transcript(folder.uri.fsPath) };
    this.render(true, true);
    const recent = this.record(folder).recent[0];
    if (savedFolder && recent) await this.run(() => this.startSession(folder, recent.id));
  }

  launcher() {
    return launchCommand(vscode.workspace.getConfiguration('orion').get('executable', '').trim());
  }

  async startSession(folder, id, adoptDraft = false) {
    if (id && id === this.state.id && this.state.link && keyFor(folder) === keyFor(this.state.folder)) {
      return this.state;
    }
    const previous = this.state;
    const launch = this.launcher();
    const next = { folder, id, transcript: new Transcript(await realpath(folder.uri.fsPath)) };
    this.phase = 'connecting';
    this.render();
    try {
      next.link = await connect({
        launch,
        cwd: folder.uri.fsPath,
        output: chunk => this.output.append(chunk),
        onUpdate: ({ sessionId, update }) => {
          if (sessionId !== next.id) return;
          if (this.state === next) {
            const turn = this.turn;
            if (turn?.state === next && this.isAcceptance(update)) this.accept(turn);
            next.transcript.update(update);
            this.scheduleRender();
          } else if (next.loading) {
            next.transcript.update(update, true);
          }
        },
        onPermission: (params, signal) => this.permission(next, params, signal),
        onClose: error => {
          next.link = undefined;
          if (next !== this.state) return;
          if (this.turn?.state === next) {
            next.transcript.settle(this.turn.entry, 'interrupted', 'Connection lost');
            next.uncertain = !this.turn.accepted;
            this.turn.controller.abort();
          }
          this.report(new Error('Connection lost. Your conversation and draft are available to recover.'));
          this.output.appendLine(String(error.message || error));
        },
      });
      const params = { cwd: folder.uri.fsPath, mcpServers: [] };
      const options = { cancellationSignal: AbortSignal.timeout(30000), stopWaitingOnCancel: true };
      next.loading = Boolean(id);
      const result = id
        ? await next.link.agent.request('session/load', { ...params, sessionId: id }, options)
        : await next.link.agent.request('session/new', params, options);
      if (!next.link || this.disposed || !vscode.workspace.isTrusted || !vscode.workspace.getWorkspaceFolder(folder.uri)) {
        throw new Error('The Orion workspace closed during connection.');
      }
      next.loading = false;
      next.id = id || result.sessionId;
      next.model = typeof result._meta?.orion?.model === 'string' ? result._meta.orion.model : undefined;
      if (adoptDraft) {
        const draft = this.draft(previous);
        this.saveDraft(draft, next);
        this.saveDraft(blank(), previous);
      }
      this.state = next;
      previous.link?.dispose();
      this.remember(next);
      this.phase = 'idle';
      this.render(true, true);
      return next;
    } catch (error) {
      next.link?.dispose();
      throw error;
    }
  }

  isAcceptance(update) {
    return update._meta?.orion?.promptAccepted === true ||
      ['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate);
  }

  accept(turn) {
    if (turn.accepted) return;
    turn.accepted = true;
    const current = this.draft(turn.state);
    if (current.text === turn.draft.text && current.refs.length === turn.draft.refs.length &&
        current.refs.every((ref, index) => ref.id === turn.draft.refs[index].id)) {
      this.saveDraft(blank(), turn.state);
    }
    this.render(false, true);
  }

  async send() {
    const draft = this.draft();
    if (!draft.text.trim()) return;
    this.folders();
    const folder = this.state.folder || await this.pickFolder();
    if (!folder) return;
    for (const ref of draft.refs) await this.workspaceFile(folder, ref.path);
    const refs = draft.refs.map(ref => ref.text === undefined ? ref.label : ref.label + '\n' + ref.text);
    const text = refs.length ? draft.text + '\n\nEditor context:\n' + refs.join('\n\n') : draft.text;
    if (text.length > MAX_PROMPT) throw new Error('Shorten the message or remove an attachment.');
    const reconciling = this.state.uncertain;
    const adopted = !this.state.id;
    const state = this.state.link ? this.state : await this.startSession(folder, this.state.id, adopted);
    if (reconciling) {
      this.notice = 'Conversation recovered. Check the last turn before sending again.';
      return;
    }
    const link = state.link;
    if (!link) throw new Error('Orion disconnected before sending.');
    const entry = state.transcript.begin(draft.text, draft.refs);
    const turn = { state, entry, draft, controller: new AbortController() };
    this.turn = turn;
    this.remember(state, draft.text);
    this.phase = 'running';
    this.render();
    try {
      const result = await link.agent.request('session/prompt', {
        sessionId: state.id,
        prompt: [{ type: 'text', text }],
      });
      this.accept(turn);
      if (result.stopReason === 'end_turn') state.transcript.settle(entry, 'completed');
      else if (result.stopReason === 'cancelled') state.transcript.settle(entry, 'cancelled', 'Stopped');
      else state.transcript.settle(entry, 'paused', 'Orion stopped · ' + result.stopReason.replaceAll('_', ' '));
    } catch (error) {
      const detail = turn.accepted ? 'The turn did not finish' : 'Delivery could not be confirmed';
      state.transcript.settle(entry, state.link ? 'failed' : 'interrupted', detail);
      throw error;
    } finally {
      turn.controller.abort();
      if (this.turn === turn) this.turn = undefined;
    }
  }

  async cancel() {
    const turn = this.turn;
    if (!turn || this.phase === 'stopping' || !turn.state.link) return;
    this.phase = 'stopping';
    turn.controller.abort();
    this.render();
    try {
      await turn.state.link.agent.notify('session/cancel', { sessionId: turn.state.id });
    } catch (error) {
      this.report(error);
    }
  }

  async permission(state, { sessionId, toolCall, options }, signal) {
    const turn = this.turn;
    if (!turn || turn.state !== state || sessionId !== state.id || turn.controller.signal.aborted || signal?.aborted) {
      return cancelled;
    }
    this.accept(turn);
    state.transcript.permission(toolCall, true);
    this.render();
    const cancellation = new vscode.CancellationTokenSource();
    const abort = () => cancellation.cancel();
    turn.controller.signal.addEventListener('abort', abort, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    let chosen;
    try {
      chosen = await vscode.window.showQuickPick(
        options.map(option => ({ label: option.name, id: option.optionId, kindOfDecision: option.kind })),
        { title: 'Orion Code · ' + (toolCall.title || 'Tool permission'), ignoreFocusOut: true },
        cancellation.token
      );
      return chosen && !cancellation.token.isCancellationRequested
        ? { outcome: { outcome: 'selected', optionId: chosen.id } }
        : cancelled;
    } finally {
      state.transcript.permission(toolCall, false, chosen?.kindOfDecision?.startsWith('reject') ? 'rejected' : undefined);
      turn.controller.signal.removeEventListener('abort', abort);
      signal?.removeEventListener('abort', abort);
      cancellation.dispose();
      this.scheduleRender();
    }
  }

  async history() {
    const folder = this.state.folder || await this.pickFolder();
    if (!folder) return;
    const recent = this.record(folder).recent.map(row => ({
      label: row.title,
      description: row.id === this.state.id ? 'Current' : undefined,
      detail: row.updated ? [new Date(row.updated).toLocaleString(), row.preview].filter(Boolean).join(' · ') : undefined,
      id: row.id,
    }));
    if (!recent.length) {
      this.notice = 'This folder has no recent conversations.';
      this.render();
      return;
    }
    const selected = await vscode.window.showQuickPick(recent, {
      title: 'Orion Code · Recent conversations',
      placeHolder: this.turn ? 'Stop the current turn before switching' : 'Search recent conversations',
    });
    if (!selected || selected.id === this.state.id && this.state.link) return;
    if (this.busy) {
      this.notice = 'Stop the current turn before switching conversations.';
      this.render();
      return;
    }
    await this.run(() => this.startSession(folder, selected.id));
  }

  async newConversation() {
    if (this.busy) return;
    await this.run(async () => {
      const folder = await this.pickFolder(false);
      if (folder) await this.startSession(folder);
    });
  }

  async workspaceFile(folder, file) {
    const root = await realpath(folder.uri.fsPath);
    if (!relativeFile(folder.uri.fsPath, file) && !relativeFile(root, file)) {
      throw new Error('Choose a file within the conversation workspace.');
    }
    const actual = await realpath(file);
    if (!relativeFile(root, actual)) throw new Error('Choose a file within the conversation workspace.');
    return vscode.Uri.file(actual);
  }

  async attachEditor(selectionOnly = false) {
    const editor = vscode.window.activeTextEditor;
    const folder = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (!folder || editor.document.uri.scheme !== 'file' || selectionOnly && editor.selection.isEmpty) {
      throw new Error('Select code in a file from your local workspace.');
    }
    const range = editor.selection.isEmpty ? undefined : editor.selection;
    const text = range ? editor.document.getText(range) : undefined;
    const start = range?.start;
    const lastLine = start && (range.end.character === 0 ? range.end.line : range.end.line + 1);
    const lines = start && (lastLine > start.line + 1 ? ':' + (start.line + 1) + '–' + lastLine : ':' + (start.line + 1));
    return this.attach(folder, editor.document.uri, text, start, lines);
  }

  async pickContext() {
    const folder = this.state.folder || await this.pickFolder();
    if (!folder) return;
    const editor = vscode.window.activeTextEditor;
    const inFolder = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri.toString() === keyFor(folder);
    const action = await vscode.window.showQuickPick([
      ...(inFolder ? [{ label: editor.selection.isEmpty ? 'Current file' : 'Current selection', active: true }] : []),
      { label: 'Search workspace files…', active: false },
    ], { title: 'Orion Code · Add context' });
    if (!action) return;
    if (action.active) {
      await this.attachEditor();
      return;
    }
    const files = await vscode.workspace.findFiles(
      new vscode.RelativePattern(folder, '**/*'), '**/{.git,node_modules}/**', 5000
    );
    const choices = files.map(uri => ({ label: relativeFile(folder.uri.fsPath, uri.fsPath), uri }));
    const selected = await vscode.window.showQuickPick(choices, {
      title: 'Orion Code · Attach file',
      placeHolder: files.length === 5000 ? 'Search the first 5,000 files or attach from the editor' : 'Search workspace files',
    });
    if (selected) await this.attach(folder, selected.uri);
  }

  async attach(folder, uri, text, start, lines) {
    if (!this.folders().some(candidate => keyFor(candidate) === keyFor(folder))) return;
    if (this.state.folder && keyFor(this.state.folder) !== keyFor(folder)) {
      throw new Error('Switch to the file’s folder before attaching it to a conversation.');
    }
    await this.workspaceFile(folder, uri.fsPath);
    const file = relativeFile(folder.uri.fsPath, uri.fsPath);
    if (!this.state.folder) {
      this.state = { folder, transcript: new Transcript(folder.uri.fsPath) };
      this.saveDraft(this.looseDraft);
      this.looseDraft = blank();
    }
    const draft = this.draft();
    const label = file + (lines || '');
    if (draft.refs.some(ref => ref.label === label && ref.text === text)) return;
    if (draft.refs.length >= 8 || draft.refs.reduce((sum, ref) => sum + (ref.text?.length ?? 0), text?.length ?? 0) > MAX_CONTEXT) {
      throw new Error('Use up to 8 attachments and 32,000 characters of selected code.');
    }
    this.saveDraft({ ...draft, refs: [...draft.refs, {
      id: randomUUID(), path: uri.fsPath, label, text, line: start?.line, character: start?.character,
    }] });
    this.render(false, true);
  }

  async reveal(file, line = 0, character = 0) {
    if (!this.state.folder) return;
    const uri = await this.workspaceFile(this.state.folder, file);
    const document = await vscode.workspace.openTextDocument(uri);
    const position = document.validatePosition(new vscode.Position(line, character));
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position) });
  }

  async openRef({ id, turn }) {
    const refs = turn ? this.state.transcript.turns.find(row => row.id === turn)?.refs : this.draft().refs;
    const ref = refs?.find(row => row.id === id);
    if (ref) await this.reveal(ref.path, ref.line, ref.character);
  }

  async openLink(href) {
    if (typeof href !== 'string' || href.length > 2048 || !this.state.folder) return;
    if (/^https?:\/\//i.test(href)) {
      await vscode.env.openExternal(vscode.Uri.parse(href));
      return;
    }
    if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith('//')) return;
    const [file, line] = href.split('#', 2);
    if (!file) return;
    const target = path.resolve(this.state.folder.uri.fsPath, decodeURIComponent(file));
    await this.reveal(target, /^L\d+$/.test(line || '') ? Math.max(0, Number(line.slice(1)) - 1) : 0);
  }

  async openDiff(turnId, changeId) {
    const change = this.state.transcript.findChange(turnId, changeId);
    if (!change || !this.state.folder) return;
    await this.workspaceFile(this.state.folder, change.path);
    const key = randomUUID();
    const before = vscode.Uri.from({ scheme: DIFF_SCHEME, path: '/' + path.basename(change.file), query: key + ':before' });
    const after = before.with({ query: key + ':after' });
    this.snapshots.set(before.toString(), change.oldText ?? '');
    this.snapshots.set(after.toString(), change.newText);
    try {
      await vscode.commands.executeCommand('vscode.diff', before, after, change.file + ' · Orion changes');
    } catch (error) {
      this.snapshots.delete(before.toString());
      this.snapshots.delete(after.toString());
      throw error;
    }
  }

  releaseSnapshot(document) {
    if (document.uri.scheme === DIFF_SCHEME) this.snapshots.delete(document.uri.toString());
  }

  async setup() {
    const folder = this.state.folder || await this.pickFolder();
    if (!folder) return;
    const launch = this.launcher();
    vscode.window.createTerminal({
      name: 'Orion Code Setup', shellPath: launch.command, shellArgs: [...launch.args, 'init'], cwd: folder.uri.fsPath,
    }).show();
  }

  async run(action) {
    if (this.busy) return;
    this.busy = true;
    this.notice = undefined;
    this.needsSetup = false;
    this.render();
    try {
      await action();
    } catch (error) {
      this.report(error);
    } finally {
      this.busy = false;
      this.phase = 'idle';
      this.render();
    }
  }

  report(error) {
    const detail = error instanceof Error ? error.message : String(error);
    this.needsSetup = /model|configured|configuration/i.test(detail) && !/tool|protocol/i.test(detail);
    this.notice = this.needsSetup ? 'Configure your Orion model to continue.' : detail;
    this.output.appendLine(detail);
    this.render();
  }

  reset() {
    this.turn?.controller.abort();
    this.state.link?.dispose();
    this.state = { transcript: new Transcript() };
    this.phase = 'idle';
    this.render(true, true);
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.renderTimer);
    this.reset();
  }
}

function activate(context) {
  const output = vscode.window.createOutputChannel('Orion Code');
  const chat = new OrionChat(context, output);
  const focus = () => vscode.commands.executeCommand('orion.chat.focus');
  const add = async selectionOnly => {
    try {
      await chat.attachEditor(selectionOnly);
      await focus();
    } catch (error) {
      await vscode.window.showInformationMessage(error.message);
    }
  };
  context.subscriptions.push(
    output, chat,
    vscode.window.registerWebviewViewProvider('orion.chat', chat),
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, {
      provideTextDocumentContent: uri => chat.snapshots.get(uri.toString()),
    }),
    vscode.workspace.onDidCloseTextDocument(document => chat.releaseSnapshot(document)),
    vscode.commands.registerCommand('orion.newSession', async () => { await focus(); await chat.newConversation(); }),
    vscode.commands.registerCommand('orion.resumeSession', async () => { await focus(); await chat.history(); }),
    vscode.commands.registerCommand('orion.cancel', () => chat.cancel()),
    vscode.commands.registerCommand('orion.setup', () => chat.setup().catch(error => chat.report(error))),
    vscode.commands.registerCommand('orion.showOutput', () => output.show()),
    vscode.commands.registerCommand('orion.sendSelection', () => add(true)),
    vscode.commands.registerCommand('orion.attachFile', () => add(false)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (chat.state.folder && !vscode.workspace.getWorkspaceFolder(chat.state.folder.uri)) chat.reset();
    })
  );
}

module.exports = { activate };

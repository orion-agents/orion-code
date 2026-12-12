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
const MAX_QUEUE = 20;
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
    this.states = new Set();
    this.state = this.createState();
  }

  createState(folder, id) {
    const queue = id ? this.savedQueue(folder, id).map(job => ({
      ...job, delivery: job.delivery ? 'unconfirmed' : undefined,
    })) : [];
    const state = {
      folder, id, untitledDraft: blank(), key: randomUUID(), transcript: new Transcript(folder?.uri.fsPath),
      queue, paused: queue.length > 0,
      approvals: new Map(),
    };
    this.states.add(state);
    return state;
  }

  get busy() {
    return this.switching || Boolean(this.state.configuring);
  }

  get phase() {
    const { state } = this;
    if (state.turn?.stopping) return 'stopping';
    if (state.connecting || this.switching) return 'connecting';
    if (state.turn) return 'running';
    return 'idle';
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
          await this.submit(message);
          break;
        case 'steerQueued': {
          if (!this.isCurrentDraft(message.key) || this.busy || !message.turnId ||
              message.turnId !== this.steerTurnId(this.state)) break;
          await this.steerQueued(this.state, message.id);
          break;
        }
        case 'startQueueEdit':
        case 'queueEditDraft':
        case 'saveQueueEdit':
        case 'cancelQueueEdit':
        case 'removeQueued':
        case 'retryQueued':
          if (this.isCurrentDraft(message.key)) await this.editQueue(this.state, message);
          break;
        case 'resumeQueue':
          if (this.isCurrentDraft(message.key) && !this.busy && !this.state.turn && !this.state.uncertain &&
              !this.state.queueEdit && !this.state.queue.some(job => job.delivery)) {
            this.state.paused = false;
            this.drain(this.state);
            this.render();
          }
          break;
        case 'recover':
          if (this.isCurrentDraft(message.key) && this.state.uncertain && this.state.folder) {
            await this.run(() => this.startSession(this.state.folder, this.state.id));
          }
          break;
        case 'restoreUnconfirmed':
          if (this.isCurrentDraft(message.key) && !this.state.uncertain && this.state.recoveryDraft) {
            if (this.restoreDraft(this.state.recoveryDraft)) this.state.recoveryDraft = undefined;
            this.render(false, true);
          }
          break;
        case 'restoreMessage': {
          if (!this.isCurrentDraft(message.key)) break;
          const turn = this.state.transcript.turns.find(row => row.id === message.id && row.status === 'failed');
          if (!turn) break;
          this.restoreDraft({ text: turn.text, refs: turn.refs });
          this.render(false, true);
          break;
        }
        case 'configure':
          if (this.isCurrentDraft(message.key)) await this.configure(message.id, message.value, true);
          break;
        case 'approval':
          if (this.isCurrentDraft(message.key)) this.state.approvals.get(message.id)?.respond(message.optionId);
          break;
        case 'newSession':
          if (this.isCurrentDraft(message.key)) await this.newConversation(true);
          break;
        case 'resumeSession':
          if (this.isCurrentDraft(message.key)) await this.resumeSession(this.state.folder, message.id);
          break;
        case 'cancel':
          if (this.isCurrentDraft(message.key)) await this.cancel();
          break;
        case 'context':
          if (this.isCurrentDraft(message.key) && !this.busy) await this.pickContext(message.action);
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

  queueKey(folder, id) {
    return 'orion.queue:' + JSON.stringify([keyFor(folder), id]);
  }

  savedQueue(folder, id) {
    return this.context.workspaceState.get(this.queueKey(folder, id)) || [];
  }

  changeQueue(state, change) {
    // Serialize changes so editing and claiming a message cannot replace each other's writes.
    state.queueWrite = (state.queueWrite || Promise.resolve()).catch(() => {}).then(async () => {
      if (state.closed) return false;
      const next = change(state.queue);
      if (next === state.queue) return false;
      await this.context.workspaceState.update(this.queueKey(state.folder, state.id), next.length ? next : undefined);
      state.queue = next;
      return true;
    });
    return state.queueWrite;
  }

  setQueuedDelivery(state, id, delivery) {
    return this.changeQueue(state, queue => queue.flatMap(job =>
      job.id !== id ? [job] : delivery === 'remove' ? [] : [{ ...job, delivery }]));
  }

  async editQueue(state, message) {
    const { id, type, text } = message;
    if (!state.id) return;
    if (type === 'startQueueEdit') {
      const job = state.queue.find(item => item.id === id && !item.delivery);
      if (job && !state.queueEdit && !state.draining) {
        state.queueEdit = { id, text: job.draft.text };
        this.render();
      }
      return;
    }
    if (type === 'queueEditDraft') {
      if (state.queueEdit?.id === id && !state.queueEdit.saving && this.validText(text)) state.queueEdit.text = text;
      return;
    }
    if (type === 'saveQueueEdit' || type === 'cancelQueueEdit') {
      const edit = state.queueEdit;
      if (edit?.id !== id || edit.saving) return;
      if (type === 'saveQueueEdit') {
        if (!this.validText(text) || !text.trim()) return;
        edit.saving = true;
        this.render();
        try {
          await this.changeQueue(state, queue => queue.map(job =>
            job.id === id && !job.delivery ? { ...job, draft: { ...job.draft, text } } : job));
        } finally {
          edit.saving = false;
        }
      }
      if (state.queueEdit === edit) state.queueEdit = undefined;
    } else {
      await this.changeQueue(state, queue => queue.flatMap(job => {
        if (job.id !== id || state.queueEdit?.id === id ||
            job.delivery === 'steering' || job.delivery === 'sending') return [job];
        if (type === 'retryQueued') return [job.delivery === 'unconfirmed' ? { ...job, delivery: undefined } : job];
        return [];
      }));
    }
    if (!state.turn && !state.queue.length && !state.uncertain) state.paused = false;
    this.render();
    void this.drain(state);
  }

  store(key, value) {
    void this.context.workspaceState.update(key, value).then(undefined, error => {
      this.output.appendLine(String(error?.message || error));
    });
  }

  draftKey(state = this.state) {
    return state.key;
  }

  isCurrentDraft(key) {
    return key === this.draftKey();
  }

  draft(state = this.state) {
    return !state.id ? state.untitledDraft : this.record(state.folder).drafts[state.id] || blank();
  }

  saveDraft(value, state = this.state) {
    if (!state.id) {
      state.untitledDraft = value;
      if (state.persistUntitled && state.folder) {
        const drafts = this.record(state.folder).drafts;
        if (value.text || value.refs.length) drafts[UNTITLED] = value;
        else delete drafts[UNTITLED];
        this.persist(state.folder);
      }
      return;
    }
    const drafts = this.record(state.folder).drafts;
    const id = state.id;
    if (value.text || value.refs.length) drafts[id] = value;
    else delete drafts[id];
    this.persist(state.folder);
  }

  restoreDraft(draft) {
    if (this.draft().text || this.draft().refs.length) {
      this.report(new Error('Clear or send the current draft before restoring this message.'));
      return false;
    }
    this.saveDraft(draft);
    return true;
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
    const recent = [row, ...record.recent.filter(item => item.id !== state.id)].filter((item, index) => {
      if (index < 30 || this.savedQueue(state.folder, item.id).length) return true;
      delete record.drafts[item.id];
      return false;
    });
    record.recent = recent;
    if (state === this.state) record.activeSession = state.id;
    this.persist(state.folder);
    if (state === this.state) this.store('orion.active-folder', keyFor(state.folder));
  }

  render(full = false, includeDraft = false) {
    if (!this.view || this.disposed) return;
    const { state } = this;
    const last = state.turn?.entry;
    const activeTool = last?.items.find(item => item.status === 'pending' || item.status === 'in_progress');
    const message = this.notice || state.notice || (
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
      runtimeVersion: state.link?.version,
      configOptions: state.configOptions || [],
      recent: state.folder ? this.recent(state.folder) : [],
      canAttachEditor: this.canAttachEditor(state.folder),
      approvals: [...state.approvals.values()].map(approval => approval.view),
      setupState: state.needsSetup || (state.link ? 'ready' :
        state.folder ? 'unchecked' : 'noFolder'),
      hasActiveTurn: Boolean(state.turn),
      steerTurnId: this.steerTurnId(state),
      queue: state.queue.filter(job => job.delivery !== 'sending').map(job => ({
        id: job.id, text: job.draft.text, delivery: job.delivery,
      })),
      queueEdit: state.queueEdit ? { ...state.queueEdit } : undefined,
      queuePaused: Boolean(state.paused),
      needsRecovery: Boolean(state.uncertain),
      hasUnconfirmed: Boolean(state.recoveryDraft),
      phase: this.phase,
      message,
      busy: Boolean(this.busy),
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
    this.states.delete(this.state);
    this.state = this.createState(folder);
    this.state.persistUntitled = true;
    this.state.untitledDraft = this.record(folder).drafts[UNTITLED] || blank();
    this.render(true, true);
    const record = this.record(folder);
    const recent = record.recent.find(row => row.id === record.activeSession) ?? record.recent[0];
    if (!savedFolder || !recent) return;
    if (this.savedQueue(folder, recent.id).length) {
      const placeholder = this.state;
      this.state = this.createState(folder, recent.id);
      this.releaseBackground(placeholder);
      this.render(true, true);
    }
    await this.run(() => this.startSession(folder, recent.id));
  }

  launcher() {
    return launchCommand(vscode.workspace.getConfiguration('orion').get('executable', '').trim());
  }

  async startSession(folder, id) {
    const previous = this.state;
    let next = id && [...this.states].find(state => state.id === id && keyFor(state.folder) === keyFor(folder));
    if (!next) next = this.createState(folder, id);
    try {
      await this.ensureConnection(next);
      this.state = next;
      this.remember(next);
      this.releaseBackground(previous);
      this.render(true, true);
      return next;
    } catch (error) {
      this.releaseBackground(next);
      throw error;
    }
  }

  async ensureConnection(state) {
    if (!state.link && !state.connecting) {
      state.connecting = this.connectSession(state).finally(() => { state.connecting = undefined; });
    }
    await state.connecting;
  }

  async connectSession(state) {
    const localDraft = this.draft(state);
    if (!state.folder) {
      state.folder = await this.pickFolder();
      if (!state.folder) throw new Error('No workspace folder selected.');
      this.saveDraft(localDraft, state);
    }
    const folder = state.folder;
    const root = await realpath(folder.uri.fsPath);
    const replay = state.id ? new Transcript(root) : undefined;
    state.transcript.root = root;
    let loading = Boolean(replay);
    let link;
    try {
      link = await connect({
        launch: this.launcher(),
        cwd: root,
        output: chunk => this.output.append(chunk),
        onUpdate: ({ sessionId, update }) => {
          if (sessionId !== state.id) return;
          if (loading) {
            replay.update(update, true);
            return;
          }
          if (state.turn && (!state.turn.accepted || !state.turn.turnId) && this.isAcceptance(update)) {
            state.turn.accepted = true;
            state.turn.turnId ||= update._meta?.orion?.turnId;
            state.transcript.settle(state.turn.entry, 'running');
          }
          state.transcript.update(update);
          if (state === this.state) this.scheduleRender();
        },
        onPermission: (params, signal) => this.permission(state, params, signal),
        onClose: error => {
          if (state.link !== link) return;
          state.link = undefined;
          state.paused = true;
          if (state.turn?.dispatched) state.uncertain = true;
          state.turn?.controller.abort();
          this.report(new Error('Connection lost. Reopen this conversation to check delivery.'), state);
          this.output.appendLine(String(error.message || error));
        },
      });
      state.link = link;
      const params = { cwd: root, mcpServers: [] };
      const options = { cancellationSignal: AbortSignal.timeout(30000), stopWaitingOnCancel: true };
      const result = state.id
        ? await link.agent.request('session/load', { ...params, sessionId: state.id }, options)
        : await link.agent.request('session/new', params, options);
      if (state.link !== link || this.disposed || state.closed || !vscode.workspace.isTrusted ||
          !vscode.workspace.getWorkspaceFolder(folder.uri)) {
        throw new Error('The Orion workspace closed during connection.');
      }
      if (!state.id) {
        const draft = this.draft(state);
        this.saveDraft(blank(), state);
        state.id = result.sessionId;
        this.saveDraft(draft, state);
      }
      loading = false;
      if (replay) {
        state.transcript = replay;
        if (state.turn) {
          const { draft } = state.turn;
          state.turn.entry = replay.begin(draft.text, draft.refs);
          replay.settle(state.turn.entry, 'sending', 'Sending…');
        }
      }
      state.uncertain = false;
      if (!state.queue.length) state.paused = false;
      state.notice = undefined;
      state.needsSetup = false;
      this.updateOptions(state, result);
      this.remember(state);
      if (state === this.state) this.render(Boolean(replay), true);
    } catch (error) {
      link?.dispose();
      if (state.link === link) state.link = undefined;
      throw error;
    }
  }

  isAcceptance(update) {
    return update._meta?.orion?.promptAccepted === true ||
      ['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate);
  }

  steerTurnId(state) {
    if (state.link?.supportsSteer && !state.turn?.stopping && !state.closed && !state.uncertain) {
      return state.turn?.turnId;
    }
  }

  async submit(message) {
    const state = this.state;
    const valid = this.isCurrentDraft(message.key) && this.validText(message.text) &&
      Boolean(message.text.trim()) && typeof message.requestId === 'string' &&
      message.requestId.length <= 100 && !this.submitted.has(message.requestId);
    const accepted = valid && !state.closed && !this.busy && !state.uncertain && state.queue.length < MAX_QUEUE;
    const acknowledge = accepted =>
      void this.view?.webview.postMessage({ type: 'submission', requestId: message.requestId, accepted });
    if (!accepted) {
      acknowledge(false);
      if (valid) this.report(new Error(state.uncertain
        ? 'Reopen this conversation before sending again.'
        : state.queue.length >= MAX_QUEUE ? 'The pending message queue is full.' : 'Try again when conversation settings finish updating.'), state);
      return;
    }
    this.submitted.add(message.requestId);
    if (this.submitted.size > 128) this.submitted.delete(this.submitted.values().next().value);
    const job = { id: message.requestId, draft: { ...this.draft(state), text: message.text } };
    const steer = message.steer && this.steerTurnId(state);
    const queued = !steer && (state.turn || state.queue.length || state.draining || state.paused);
    if (queued) {
      try {
        if (!state.id) await this.ensureConnection(state);
        if (!await this.changeQueue(state, queue => queue.length < MAX_QUEUE ? [...queue, job] : queue)) {
          acknowledge(false);
          return;
        }
      } catch (error) {
        acknowledge(false);
        this.report(error, state);
        return;
      }
    }
    this.notice = undefined;
    state.notice = undefined;
    this.saveDraft(blank(), state);
    acknowledge(true);
    if (steer) return this.steer(state, job, state.turn);
    if (!queued) return this.sendPrompt(state, job);
    this.render(false, state === this.state);
    void this.drain(state);
  }

  async promptText(state, draft) {
    for (const ref of draft.refs) await this.workspaceFile(state.folder, ref.path);
    const refs = draft.refs.map(ref => ref.text === undefined ? ref.label : ref.label + '\n' + ref.text);
    const text = refs.length ? draft.text + '\n\nEditor context:\n' + refs.join('\n\n') : draft.text;
    if (text.length > MAX_PROMPT) throw new Error('Shorten the message or remove an attachment.');
    return text;
  }

  async drain(state) {
    const blocked = () => state.turn || state.paused || state.configuring || state.closed ||
      state.queueEdit || !state.queue.length || state.queue.some(job => job.delivery);
    if (state.draining || blocked()) return;
    state.draining = true;
    try {
      let job;
      const claimed = await this.changeQueue(state, queue => {
        if (blocked()) return queue;
        [job] = queue;
        return [{ ...job, delivery: 'sending' }, ...queue.slice(1)];
      });
      if (claimed && !state.closed) void this.sendPrompt(state, job, true);
    } catch (error) {
      state.paused = true;
      this.report(error, state);
    } finally {
      state.draining = false;
    }
  }

  async sendPrompt(state, job, fromQueue = false) {
    const { draft } = job;
    const entry = state.transcript.begin(draft.text, draft.refs);
    state.transcript.settle(entry, 'sending', 'Sending…');
    const turn = { entry, controller: new AbortController() };
    state.turn = turn;
    const render = () => { if (state === this.state) this.render(false, true); };
    let delivery = 'remove';
    render();
    try {
      this.folders();
      await this.ensureConnection(state);
      const text = await this.promptText(state, draft);
      if (state.closed || turn.controller.signal.aborted || !state.link) {
        throw new Error('Orion disconnected before sending.');
      }
      this.remember(state, draft.text);
      turn.dispatched = true;
      const result = await state.link.agent.request('session/prompt', {
        sessionId: state.id,
        prompt: [{ type: 'text', text }],
      });
      if (result.stopReason === 'end_turn') state.transcript.settle(turn.entry, 'completed');
      else if (result.stopReason === 'cancelled') {
        state.paused = true;
        state.transcript.settle(turn.entry, 'cancelled', 'Stopped');
      } else {
        state.paused = true;
        state.transcript.settle(turn.entry, 'paused', 'Orion stopped · ' + result.stopReason.replaceAll('_', ' '));
      }
    } catch (error) {
      state.paused = true;
      if (turn.dispatched && !state.link) {
        state.uncertain = true;
        if (!fromQueue && !turn.accepted) state.recoveryDraft = draft;
      }
      const detail = state.uncertain ? 'Delivery could not be confirmed' :
        turn.accepted ? 'The turn did not finish' : 'Message failed to send';
      state.transcript.settle(turn.entry, state.uncertain ? 'interrupted' : 'failed', detail);
      const current = this.draft(state);
      if (fromQueue) {
        if (!turn.dispatched) delivery = undefined;
        else if (!turn.accepted) delivery = 'unconfirmed';
      } else if (!turn.dispatched && !state.closed && !current.text && !current.refs.length) {
        this.saveDraft(draft, state);
      }
      this.report(error, state);
    } finally {
      if (fromQueue) await this.finishQueued(state, job, delivery);
      turn.controller.abort();
      if (state.turn === turn) state.turn = undefined;
      if (!state.queue.length && !state.uncertain) state.paused = false;
      if (state === this.state) render();
      else this.render();
      this.releaseBackground(state);
      void this.drain(state);
    }
  }

  async finishQueued(state, job, delivery) {
    try {
      await this.setQueuedDelivery(state, job.id, delivery);
    } catch (error) {
      // A failed receipt write leaves the on-disk claim intact for restart recovery.
      state.queue = state.queue.map(item => item.id === job.id ? { ...item, delivery: 'unconfirmed' } : item);
      state.paused = true;
      this.report(error, state);
    }
  }

  async steerQueued(state, id) {
    const turn = state.turn;
    let job;
    const claimed = await this.changeQueue(state, queue => {
      if (state.turn !== turn || state.queueEdit?.id === id || !this.steerTurnId(state)) return queue;
      job = queue.find(item => item.id === id && !item.delivery);
      return job ? queue.map(item => item === job ? { ...job, delivery: 'steering' } : item) : queue;
    });
    if (!claimed || state.closed) return;
    this.notice = undefined;
    state.notice = undefined;
    this.render();
    await this.steer(state, job, turn, true);
  }

  async steer(state, job, turn, fromQueue = false) {
    const link = state.link;
    let delivery = 'remove';
    let dispatched = false;
    try {
      const text = await this.promptText(state, job.draft);
      if (state.turn !== turn || state.link !== link || !this.steerTurnId(state)) {
        throw new Error('The active turn ended.');
      }
      dispatched = true;
      await link.agent.request('_orion/steer', { sessionId: state.id, turnId: turn.turnId, text });
      state.transcript.steering(turn.entry, job.draft.text, job.draft.refs);
    } catch (error) {
      if (state.closed) return;
      if (dispatched && state.link !== link) {
        state.uncertain = true;
        state.paused = true;
        if (fromQueue) delivery = 'unconfirmed';
        else state.recoveryDraft = job.draft;
        state.transcript.steering(turn.entry, job.draft.text, job.draft.refs, 'Delivery could not be confirmed');
        this.report(error, state);
      } else {
        if (fromQueue) delivery = undefined;
        else {
          try {
            await this.changeQueue(state, queue => [...queue, job]);
          } catch (saveError) {
            state.recoveryDraft = job.draft;
            this.report(saveError, state);
            return;
          }
        }
        state.notice = 'Could not steer the active turn. Your message is queued.';
      }
    } finally {
      if (fromQueue) await this.finishQueued(state, job, delivery);
      if (!state.turn && !state.queue.length && !state.uncertain) state.paused = false;
      if (state === this.state) this.render(false, true);
      this.releaseBackground(state);
      void this.drain(state);
    }
  }

  updateOptions(state, result) {
    state.configOptions = (result.configOptions || []).filter(option => option.type === 'select');
    state.model = state.configOptions.find(option => option.id === 'model')?.currentValue ||
      result._meta?.orion?.model || state.model;
  }

  async configure(id, value, inline = false) {
    const state = this.state;
    if (this.busy || state.turn || !['model', 'permission'].includes(id)) return;
    state.configuring = true;
    this.render();
    try {
      await this.ensureConnection(state);
      if (this.state !== state || state.closed) return;
      if (inline && value === undefined) return;
      const option = state.configOptions.find(option => option.id === id);
      if (!option) {
        if (!inline && id === 'model') await this.setup();
        else this.report(new Error('Update Orion CLI to 0.5.2 or later for conversation configuration.'), state);
        return;
      }
      const selected = inline ? value : (await vscode.window.showQuickPick(option.options.map(item => ({
        id: item.value,
        label: item.name,
        description: item.value === option.currentValue ? 'Current' : item.description,
      })), { title: 'Orion Code · ' + option.name }))?.id;
      if (state.closed || !state.link || selected === option.currentValue ||
          !option.options.some(item => item.value === selected)) return;
      const result = await state.link.agent.request('session/set_config_option', {
        sessionId: state.id, configId: id, value: selected,
      });
      this.updateOptions(state, result);
      state.notice = undefined;
    } catch (error) {
      this.report(error, state);
    } finally {
      state.configuring = false;
      if (state === this.state) this.render(false, true);
      this.releaseBackground(state);
    }
  }

  releaseBackground(state) {
    if (state === this.state || state.turn || state.connecting || state.configuring ||
        state.queue.length || state.uncertain || state.recoveryDraft) return;
    state.link?.dispose();
    state.link = undefined;
    this.states.delete(state);
  }

  async cancel() {
    const state = this.state;
    const turn = state.turn;
    if (!turn || turn.stopping) return;
    turn.stopping = true;
    state.paused = true;
    turn.controller.abort();
    this.render();
    try {
      if (turn.dispatched && state.link) await state.link.agent.notify('session/cancel', { sessionId: state.id });
    } catch (error) {
      this.report(error);
    }
  }

  async permission(state, { sessionId, toolCall, options }, signal) {
    const turn = state.turn;
    if (!turn || sessionId !== state.id || turn.controller.signal.aborted || signal?.aborted) {
      return cancelled;
    }
    turn.accepted = true;
    state.transcript.settle(turn.entry, 'running');
    state.transcript.permission(toolCall, true);
    const id = randomUUID();
    const result = await new Promise(resolve => {
      const finish = decision => {
        if (!state.approvals.delete(id)) return;
        turn.controller.signal.removeEventListener('abort', abort);
        signal?.removeEventListener('abort', abort);
        resolve(decision);
      };
      const abort = () => finish(cancelled);
      state.approvals.set(id, {
        view: {
          id, title: toolCall.title || 'Tool permission',
          options: options.map(option => ({ id: option.optionId, name: option.name, kind: option.kind })),
        },
        respond: optionId => {
          if (optionId === null) return abort();
          if (options.some(option => option.optionId === optionId)) {
            finish({ outcome: { outcome: 'selected', optionId } });
          }
        },
      });
      turn.controller.signal.addEventListener('abort', abort, { once: true });
      signal?.addEventListener('abort', abort, { once: true });
      this.render();
    });
    const rejected = result.outcome.outcome === 'selected' &&
      options.find(option => option.optionId === result.outcome.optionId)?.kind.startsWith('reject');
    state.transcript.permission(toolCall, false, rejected ? 'rejected' : undefined);
    this.render();
    return result;
  }

  recent(folder) {
    const active = new Map([...this.states]
      .filter(state => state.id && keyFor(state.folder) === keyFor(folder))
      .map(state => [state.id, state]));
    return this.record(folder).recent.map(row => {
      const state = active.get(row.id);
      const status = state?.approvals.size ? 'Needs approval' : state?.turn?.stopping ? 'Stopping' :
        state?.turn ? 'Running' : (state?.queue.length ?? this.savedQueue(folder, row.id).length) ? 'Queued' : '';
      return { ...row, current: state === this.state, status };
    });
  }

  async resumeSession(folder, id) {
    if (this.busy || !folder || !this.record(folder).recent.some(row => row.id === id) ||
        id === this.state.id && this.state.link) return;
    await this.run(() => this.startSession(folder, id));
  }

  async history() {
    const folder = this.state.folder || await this.pickFolder();
    if (!folder) return;
    const recent = this.record(folder).recent.map(row => ({
      label: row.title,
      description: row.id === this.state.id ? 'Current' :
        [...this.states].some(state => state.id === row.id && state.turn) ? 'Running' : undefined,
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
      placeHolder: 'Search recent conversations',
    });
    if (selected) await this.resumeSession(folder, selected.id);
  }

  async newConversation(preferCurrent = false) {
    if (this.busy) return;
    await this.run(async () => {
      const folder = await this.pickFolder(preferCurrent);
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

  canAttachEditor(folder) {
    const editor = vscode.window.activeTextEditor;
    const editorFolder = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
    return Boolean(editorFolder && editor.document.uri.scheme === 'file' &&
      (!folder || keyFor(editorFolder) === keyFor(folder)));
  }

  async pickContext(action) {
    if (action === 'editor') {
      await this.attachEditor();
      return;
    }
    if (action !== 'file') return;
    const state = this.state;
    const folder = state.folder || await this.pickFolder();
    if (!folder || state !== this.state) return;
    const [selected] = await vscode.window.showOpenDialog({
      defaultUri: folder.uri, canSelectFiles: true, canSelectFolders: false, openLabel: 'Attach to Orion',
    }) || [];
    if (selected?.scheme === 'file' && state === this.state) await this.attach(folder, selected);
  }

  async attach(folder, uri, text, start, lines) {
    const state = this.state;
    if (!this.folders().some(candidate => keyFor(candidate) === keyFor(folder))) return;
    if (this.state.folder && keyFor(this.state.folder) !== keyFor(folder)) {
      throw new Error('Switch to the file’s folder before attaching it to a conversation.');
    }
    await this.workspaceFile(folder, uri.fsPath);
    if (this.state !== state || state.closed) return;
    const file = relativeFile(folder.uri.fsPath, uri.fsPath);
    if (!this.state.folder) {
      state.folder = folder;
      state.transcript.root = folder.uri.fsPath;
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
    const row = turn ? this.state.transcript.turns.find(item => item.id === turn) : undefined;
    const refs = turn ? [...(row?.refs || []), ...(row?.items.flatMap(item => item.refs || []) || [])] : this.draft().refs;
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
    if (this.switching) return;
    this.switching = true;
    this.notice = undefined;
    this.state.needsSetup = false;
    this.render();
    try {
      await action();
    } catch (error) {
      this.report(error);
    } finally {
      this.switching = false;
      this.render();
    }
  }

  report(error, state = this.state) {
    const detail = error instanceof Error ? error.message : String(error);
    state.notice = detail;
    this.output.appendLine(detail);
    if (state === this.state) {
      state.needsSetup = /cli was not found/i.test(detail) ? 'missingCli' :
        error?.code === -32000 || /configure a model|orion init/i.test(detail) ? 'needsSetup' : false;
      this.render();
    }
  }

  closeState(state) {
    state.closed = true;
    state.turn?.controller.abort();
    state.link?.dispose();
    state.link = undefined;
    this.states.delete(state);
  }

  reset() {
    for (const state of this.states) this.closeState(state);
    this.state = this.createState();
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
    vscode.commands.registerCommand('orion.selectModel', () => chat.configure('model')),
    vscode.commands.registerCommand('orion.selectPermissions', () => chat.configure('permission')),
    vscode.window.onDidChangeActiveTextEditor(() => chat.render()),
    vscode.commands.registerCommand('orion.showOutput', () => output.show()),
    vscode.commands.registerCommand('orion.sendSelection', () => add(true)),
    vscode.commands.registerCommand('orion.attachFile', () => add(false)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      for (const state of chat.states) {
        if (!state.folder || vscode.workspace.getWorkspaceFolder(state.folder.uri)) continue;
        chat.closeState(state);
        if (state === chat.state) {
          chat.state = chat.createState();
          chat.render(true, true);
        }
      }
    })
  );
}

module.exports = { activate };

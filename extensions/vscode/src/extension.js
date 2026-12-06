const vscode = require('vscode');
const path = require('node:path');
const { connect, launchCommand } = require('./transport');
const { Transcript } = require('./transcript');
const { chatHtml } = require('./html');

const INSTALL = 'Install Orion Code 0.5.0 and configure a model to get started.';
const cancelled = { outcome: { outcome: 'cancelled' } };
const workspaceKey = folder => 'orion.session:' + folder.uri.toString();

class OrionChat {
  constructor(context, output) {
    this.context = context;
    this.output = output;
    this.transcript = new Transcript();
    this.status = INSTALL;
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
    const messages = view.webview.onDidReceiveMessage(message => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'ready') this.render();
      if (message.type === 'send') void this.run(() => this.send(message.text), { report: true });
      if (message.type === 'new') void this.run(() => this.open(false));
      if (message.type === 'resume') void this.run(() => this.open(true));
      if (message.type === 'cancel') void this.cancel();
      if (message.type === 'setup') void this.setup();
    });
    view.onDidDispose(() => {
      messages.dispose();
      if (this.view === view) this.view = undefined;
    });
    view.webview.html = chatHtml(view.webview, this.context.extensionUri);
  }

  render() {
    void this.view?.webview.postMessage({
      entries: this.transcript.entries,
      status: this.status,
      busy: Boolean(this.busy),
      canCancel: Boolean(this.turn),
      folder: this.folder?.name,
    });
  }

  scheduleRender() {
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      this.render();
    }, 40);
  }

  async pickFolder() {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before starting Orion.');
    if (vscode.env.remoteName) throw new Error('Open a local desktop workspace to use Orion.');
    const folders = vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === 'file') || [];
    if (folders.length === 0) throw new Error('Open a local project folder to use Orion.');
    if (folders.length === 1) return folders[0];
    return vscode.window.showWorkspaceFolderPick({ placeHolder: 'Select a folder for Orion Code' });
  }

  launcher() {
    return launchCommand(vscode.workspace.getConfiguration('orion').get('executable', '').trim());
  }

  async open(resume) {
    const folder = await this.pickFolder();
    if (!folder) return false;
    await this.startSession(folder, resume);
    return true;
  }

  async startSession(folder, resume) {
    const saved = resume && this.context.workspaceState.get(workspaceKey(folder));
    if (resume && !saved) {
      this.status = 'There is no saved Orion session for ' + folder.name + '.';
      return;
    }
    const launch = this.launcher();
    this.disconnect();
    this.transcript = new Transcript();
    this.folder = folder;
    this.status = 'Connecting to Orion…';
    this.render();
    let link;
    try {
      link = await connect({
        launch,
        cwd: folder.uri.fsPath,
        output: chunk => this.output.append(chunk),
        onUpdate: ({ sessionId, update }) => {
          if (sessionId !== this.sessionId) return;
          this.transcript.update(update);
          this.scheduleRender();
        },
        onPermission: (params, signal) => this.permission(params, signal),
        onClose: error => {
          if (this.link !== link) return;
          this.disconnect();
          this.reportError(error);
        },
      });
      if (this.disposed || !vscode.workspace.isTrusted || !vscode.workspace.getWorkspaceFolder(folder.uri)) {
        link.dispose();
        throw new Error('The Orion workspace was closed or is no longer trusted.');
      }
      this.link = link;
      const params = { cwd: folder.uri.fsPath, mcpServers: [] };
      const options = { cancellationSignal: AbortSignal.timeout(30000), stopWaitingOnCancel: true };
      if (saved) {
        this.sessionId = saved;
        await link.agent.request('session/load', { ...params, sessionId: saved }, options);
      } else {
        const { sessionId } = await link.agent.request('session/new', params, options);
        this.sessionId = sessionId;
        await this.context.workspaceState.update(workspaceKey(folder), sessionId);
      }
      this.status = 'Orion ' + link.version + ' · Ready';
    } catch (error) {
      if (this.link === link) this.disconnect();
      throw error;
    }
  }

  async send(text, folder) {
    if (typeof text !== 'string' || !text.trim()) return;
    if (text.length > 64000) throw new Error('Send up to 64,000 characters per message.');
    if (!this.link || (folder && folder.uri.toString() !== this.folder?.uri.toString())) {
      if (folder) await this.startSession(folder, false);
      else if (!(await this.open(false))) return;
    }
    if (!this.link || !this.sessionId) return;
    const { link, sessionId } = this;
    const turn = new AbortController();
    this.turn = turn;
    this.transcript.add('user', text);
    void this.view?.webview.postMessage({ acceptedDraft: text });
    this.status = 'Orion is working…';
    this.render();
    try {
      const result = await link.agent.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }],
      });
      if (this.link === link) {
        this.status = result.stopReason === 'end_turn'
          ? 'Ready'
          : 'Turn ended · ' + result.stopReason.replaceAll('_', ' ');
      }
    } finally {
      turn.abort();
      if (this.turn === turn) this.turn = undefined;
    }
  }

  async cancel() {
    if (!this.turn || !this.link) return;
    this.turn.abort();
    this.status = 'Cancelling…';
    this.render();
    try {
      await this.link.agent.notify('session/cancel', { sessionId: this.sessionId });
    } catch (error) {
      this.reportError(error);
    }
  }

  async permission({ sessionId, toolCall, options }, signal) {
    const turn = this.turn?.signal;
    if (sessionId !== this.sessionId || !turn || turn.aborted || signal?.aborted) return cancelled;
    const cancellation = new vscode.CancellationTokenSource();
    const abort = () => cancellation.cancel();
    turn.addEventListener('abort', abort, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const choice = await vscode.window.showQuickPick(
        options.map(option => ({ label: option.name, id: option.optionId })),
        { title: 'Orion Code · ' + (toolCall.title || 'Tool permission'), ignoreFocusOut: true },
        cancellation.token
      );
      return choice && !cancellation.token.isCancellationRequested
        ? { outcome: { outcome: 'selected', optionId: choice.id } }
        : cancelled;
    } finally {
      turn.removeEventListener('abort', abort);
      signal?.removeEventListener('abort', abort);
      cancellation.dispose();
    }
  }

  async setup() {
    try {
      const folder = await this.pickFolder();
      if (!folder) return;
      const launch = this.launcher();
      vscode.window.createTerminal({
        name: 'Orion Code Setup',
        shellPath: launch.command,
        shellArgs: [...launch.args, 'init'],
        cwd: folder.uri.fsPath,
      }).show();
    } catch (error) {
      this.reportError(error, true);
    }
  }

  async run(action, { report = false } = {}) {
    if (this.busy) return;
    this.busy = true;
    this.render();
    try {
      await action();
    } catch (error) {
      this.reportError(error, report);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  reportError(error, showMessage = false) {
    this.status = error?.code === -32000
      ? 'Configure a model, then send the message again.'
      : error instanceof Error ? error.message : String(error);
    this.output.appendLine(this.status);
    if (showMessage && !this.view?.visible) void vscode.window.showErrorMessage(this.status);
    this.render();
  }

  disconnect() {
    this.turn?.abort();
    this.turn = undefined;
    const link = this.link;
    this.link = undefined;
    this.sessionId = undefined;
    link?.dispose();
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.renderTimer);
    this.disconnect();
  }
}

function activate(context) {
  const output = vscode.window.createOutputChannel('Orion Code');
  const chat = new OrionChat(context, output);
  const focus = () => vscode.commands.executeCommand('orion.chat.focus');
  context.subscriptions.push(
    output, chat,
    vscode.window.registerWebviewViewProvider('orion.chat', chat),
    vscode.commands.registerCommand('orion.newSession', async () => {
      await focus();
      return chat.run(() => chat.open(false));
    }),
    vscode.commands.registerCommand('orion.resumeSession', async () => {
      await focus();
      return chat.run(() => chat.open(true));
    }),
    vscode.commands.registerCommand('orion.cancel', () => chat.cancel()),
    vscode.commands.registerCommand('orion.setup', () => chat.setup()),
    vscode.commands.registerCommand('orion.showOutput', () => output.show()),
    vscode.commands.registerCommand('orion.sendSelection', async () => {
      const editor = vscode.window.activeTextEditor;
      const folder = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
      if (!folder || folder.uri.scheme !== 'file' || editor.selection.isEmpty) {
        return vscode.window.showInformationMessage('Select text in a file in the local workspace.');
      }
      const file = path.relative(folder.uri.fsPath, editor.document.uri.fsPath);
      const selected = editor.document.getText(editor.selection);
      const location = file + ':' + (editor.selection.start.line + 1);
      const question = await vscode.window.showInputBox({ prompt: 'What should Orion do with this selection?' });
      if (!question?.trim()) return;
      await focus();
      return chat.run(() => chat.send(question + '\n\nSelection from ' + location + '\n' + selected, folder));
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (!chat.folder || vscode.workspace.getWorkspaceFolder(chat.folder.uri)) return;
      chat.disconnect();
      chat.folder = undefined;
      chat.transcript = new Transcript();
      chat.status = INSTALL;
      chat.render();
    })
  );
}

module.exports = { activate };

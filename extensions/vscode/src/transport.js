const { spawn } = require('node:child_process');
const { accessSync, constants } = require('node:fs');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

function canExecute(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function launchCommand(executable, env = process.env, platform = process.platform) {
  if (executable && !path.isAbsolute(executable)) {
    throw new Error('Set orion.executable to an absolute path in VS Code user settings.');
  }
  const windows = platform === 'win32';
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(path.isAbsolute);
  const orion = executable || dirs.map(dir => path.join(dir, windows ? 'orion.cmd' : 'orion')).find(canExecute);
  if (!orion) {
    throw new Error('Orion CLI was not found. Install @orion-agents/orion-code, or set orion.executable.');
  }
  if (windows && path.extname(orion).toLowerCase() === '.cmd') {
    // Resolve npm's known package entry directly, without interpreting the .cmd file.
    const script = path.join(path.dirname(orion), 'node_modules', '@orion-agents', 'orion-code', 'bin', 'orion');
    accessSync(script, constants.R_OK);
    const node = [path.dirname(orion), ...dirs].map(dir => path.join(dir, 'node.exe')).find(canExecute);
    if (!node) throw new Error('Node.js 22.12+, 24, or 26 is required on PATH.');
    return { command: node, args: [script] };
  }
  if (windows && path.extname(orion).toLowerCase() !== '.exe') {
    throw new Error('Point orion.executable to the npm-installed orion.cmd or an Orion executable.');
  }
  return { command: orion, args: [] };
}

async function connect({ launch, cwd, env, output, onUpdate, onPermission, onClose }) {
  const { client, ndJsonStream, PROTOCOL_VERSION } = await import('@agentclientprotocol/sdk');
  const child = spawn(launch.command, [...launch.args, 'acp'], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  let connection;
  let failure;
  let disposed = false;
  const stop = error => {
    failure ||= error;
    connection?.close(error);
  };
  child.once('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.stderr.on('error', stop);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => output(chunk));
  child.once('exit', (code, signal) => stop(new Error('Orion stopped (' + (signal || code) + ').')));
  const dispose = () => {
    disposed = true;
    connection?.close();
    child.kill();
  };
  try {
    connection = client()
      .onNotification('session/update', ({ params }) => onUpdate(params))
      .onRequest('session/request_permission', ({ params, signal }) => onPermission(params, signal))
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
    const { agent } = connection;
    const initialized = await agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { _meta: { 'orion-vscode-diff': true, 'orion-model-setup': true, 'orion-goal': true } },
      clientInfo: { name: 'orion-code-vscode', title: 'Orion Code for VS Code', version: require('../package.json').version },
    }, { cancellationSignal: AbortSignal.timeout(15000), stopWaitingOnCancel: true });
    if (initialized.protocolVersion !== PROTOCOL_VERSION || initialized.agentInfo?.name !== 'orion-code') {
      throw new Error('The configured executable did not identify itself as a compatible Orion Code agent.');
    }
    void connection.closed.then(() => {
      if (disposed) return;
      dispose();
      onClose(failure || new Error('The Orion connection closed.'));
    });
    return {
      agent, dispose, closed, version: initialized.agentInfo.version,
      supportsSteer: initialized.agentCapabilities?._meta?.['orion-steer'] === true,
      supportsDiff: initialized.agentCapabilities?._meta?.['orion-vscode-diff'] === true,
      supportsModelSetup: initialized.agentCapabilities?._meta?.['orion-model-setup'] === true,
      supportsGoal: initialized.agentCapabilities?._meta?.['orion-goal'] === true,
    };
  } catch (error) {
    dispose();
    throw failure || error;
  }
}

module.exports = { connect, launchCommand };

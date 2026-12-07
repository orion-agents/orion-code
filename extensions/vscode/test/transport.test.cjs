const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { connect, launchCommand } = require('../src/transport');
const { Transcript } = require('../src/transcript');

test('launch requires an absolute user override or an executable on an absolute PATH', () => {
  assert.throws(() => launchCommand('./orion'), /absolute path/);
  assert.throws(() => launchCommand('', { PATH: '.' }), /CLI was not found/);
  assert.deepEqual(launchCommand(process.execPath), { command: process.execPath, args: [] });
});

test('ACP subprocess streams tool progress, prompts for permission and supports cancel and restore', async t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'orion-vscode-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = path.join(cwd, 'agent.cjs');
  writeFileSync(script, String.raw`
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const send = message => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...message}) + '\n');
    const reply = (id, result) => send({id, result});
    const sessionId = 'fixture-session';
    let pending;
    function update(value) { send({method:'session/update', params:{sessionId, update:value}}); }
    rl.on('line', line => {
      const {id, method, params, result} = JSON.parse(line);
      if (id === 'permission') {
        if (result.outcome.optionId !== 'once') process.exit(2);
        update({sessionUpdate:'tool_call_update', toolCallId:'read', status:'completed',
          content:[{type:'content', content:{type:'text',text:'read completed'}}]});
        update({sessionUpdate:'agent_message_chunk', content:{type:'text',text:'hello '}});
        update({sessionUpdate:'agent_message_chunk', content:{type:'text',text:'editor'}});
        return reply(pending, {stopReason:'end_turn'});
      }
      if (method === 'initialize') return reply(id, {
        protocolVersion:params.protocolVersion, agentInfo:{name:'orion-code',version:'0.5.0'},
        agentCapabilities:{loadSession:true}, authMethods:[] });
      if (method === 'session/new') return reply(id,{sessionId});
      if (method === 'session/load') return reply(id,{});
      if (method === 'session/prompt') {
        pending = id;
        if (params.prompt[0].text === 'wait') return;
        update({sessionUpdate:'tool_call', toolCallId:'read', title:'read_file', status:'pending'});
        return send({id:'permission', method:'session/request_permission', params:{
          sessionId, toolCall:{toolCallId:'read'}, options:[{optionId:'once', name:'Allow once',kind:'allow_once'}]
        }});
      }
      if (method === 'session/cancel') return reply(pending,{stopReason:'cancelled'});
    });
  `);
  const transcript = new Transcript();
  const permissions = [];
  const link = await connect({
    launch: { command: process.execPath, args: [script] },
    cwd,
    output: () => {},
    onClose: () => {},
    onUpdate: ({ update }) => transcript.update(update),
    onPermission: ({ options }) => {
      permissions.push(options[0].optionId);
      return { outcome: { outcome: 'selected', optionId: options[0].optionId } };
    },
  });
  t.after(() => link.dispose());
  const { sessionId } = await link.agent.request('session/new', { cwd, mcpServers: [] });
  const prompt = text => link.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  assert.equal((await prompt('read')).stopReason, 'end_turn');
  assert.deepEqual(permissions, ['once']);
  const [turn] = transcript.read();
  assert.deepEqual(turn.items.map(({ id, ...item }) => item), [
    { type: 'tool', title: 'read_file', status: 'completed', text: 'read completed' },
    { type: 'answer', text: 'hello editor' },
  ]);
  const pending = prompt('wait');
  await link.agent.notify('session/cancel', { sessionId });
  assert.equal((await pending).stopReason, 'cancelled');
  assert.deepEqual(await link.agent.request('session/load', { cwd, mcpServers: [], sessionId }), {});
});

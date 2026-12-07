const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { Transcript } = require('../src/transcript');

const root = path.resolve('fixture-root');
const update = (transcript, id, status, content = [], meta) => transcript.update({
  sessionUpdate: 'tool_call_update',
  toolCallId: id,
  status,
  content,
  _meta: meta,
});
const diff = (file, oldText, newText) => ({ type: 'diff', path: file, oldText, newText });

test('keeps historical turns separate and emits only changed live items', () => {
  const transcript = new Transcript(root);
  const chunk = (role, id, text) => ({
    sessionUpdate: role + '_message_chunk', messageId: id, content: { type: 'text', text },
  });
  for (let index = 0; index < 1000; index++) {
    transcript.update(chunk('user', 'u-' + index, 'old question'), true);
    transcript.update(chunk('agent', 'a-' + index, 'old answer'), true);
  }
  assert.equal(transcript.read(true).length, 1000);
  assert.deepEqual(transcript.read(), []);
  const turn = transcript.begin('current question');
  transcript.update(chunk('user', 'ack', 'current question'));
  transcript.update(chunk('agent', 'active-answer', 'Hello'));
  const [first] = transcript.read();
  assert.equal(first.text, 'current question');
  assert.equal(first.items.length, 1);
  for (let index = 0; index < 100; index++) {
    transcript.update(chunk('agent', 'active-answer', '!'));
    const [patch] = transcript.read();
    assert.equal(patch.id, turn.id);
    assert.equal(patch.items.length, 1);
    assert.equal(patch.items[0].id, first.items[0].id);
  }
});

test('only merges contiguous file evidence and sends paths rather than file text to the webview', () => {
  const transcript = new Transcript(root);
  const turn = transcript.begin('Edit files');
  const file = path.join(root, 'tracked.js');
  const newFile = path.join(root, 'new.js');
  update(transcript, 'edit-1', 'completed', [diff(file, 'old\nuser dirty', 'one\nuser dirty')]);
  update(transcript, 'edit-2', 'completed', [diff(file, 'one\nuser dirty', 'two\nuser dirty')]);
  update(transcript, 'external-gap', 'completed', [diff(file, 'external', 'three')]);
  update(transcript, 'create', 'completed', [diff(newFile, null, 'new file')]);
  update(transcript, 'out-of-scope', 'completed', [diff(path.join(root, '..', 'outside'), '', 'ignored')]);
  const [patch] = transcript.read();
  assert.deepEqual(patch.changes.map(change => change.file), ['tracked.js', 'tracked.js', 'new.js']);
  assert.equal(patch.items.some(item => item.changes), false);
  assert.deepEqual(
    patch.changes.map(change => {
      const { oldText, newText } = transcript.findChange(turn.id, change.id);
      return [oldText, newText];
    }),
    [['old\nuser dirty', 'two\nuser dirty'], ['external', 'three'], [null, 'new file']]
  );
});

test('cancelled turns remove pending tool states and expose unavailable diff explicitly', () => {
  const transcript = new Transcript(root);
  const turn = transcript.begin('Stop');
  transcript.permission({ toolCallId: 'approval', title: 'Edit' }, true);
  transcript.permission({ toolCallId: 'approval' }, false, 'rejected');
  update(transcript, 'running', 'in_progress');
  update(transcript, 'old', 'completed', [], { orion: { diffUnavailable: 'expired' } });
  transcript.settle(turn, 'cancelled', 'Stopped');
  const [patch] = transcript.read();
  assert.deepEqual(patch.items.map(item => item.status), ['rejected', 'cancelled', 'completed']);
  assert.equal(patch.items[0].awaitingApproval, false);
  assert.equal(patch.items[2].diffUnavailable, 'expired');
});

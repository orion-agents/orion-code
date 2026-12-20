const path = require('node:path');

const terminalTools = new Set(['completed', 'failed', 'cancelled', 'rejected']);
const toolOutcomes = new Set(['rejected', 'blocked', 'cancelled', 'unknown', 'timed_out']);

function relativeFile(root, file) {
  if (!file || !path.isAbsolute(file)) return undefined;
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return undefined;
  }
  return relative.split(path.sep).join('/');
}

class Transcript {
  turns = [];
  tools = new Map();
  dirty = new Map();
  sequence = 0;

  constructor(root = process.cwd()) {
    this.root = root;
  }

  begin(text, refs = []) {
    const turn = { id: 'turn-' + ++this.sequence, text, refs, items: [], status: 'running' };
    this.turns.push(turn);
    this.touch(turn);
    return turn;
  }

  touch(turn, item) {
    let items = this.dirty.get(turn);
    if (!items) this.dirty.set(turn, items = new Set());
    if (item) items.add(item);
  }

  settle(turn, status, detail) {
    if (!turn) return;
    turn.status = status;
    turn.detail = detail;
    if (status !== 'running') {
      for (const item of turn.items) {
        if (item.type === 'tool' && !terminalTools.has(item.status)) {
          item.status = status === 'interrupted' ? 'failed' : 'cancelled';
          this.touch(turn, item);
        }
      }
    }
    this.touch(turn);
  }

  update(update, replay = false) {
    const lastTurn = this.turns.at(-1);
    if (update.sessionUpdate === 'user_message_chunk') {
      if (!replay || update.content?.type !== 'text' || !update.content.text) return;
      if (lastTurn?.messageId && lastTurn.messageId === update.messageId) {
        lastTurn.text += update.content.text;
        this.touch(lastTurn);
      } else {
        const turn = this.begin(update.content.text);
        turn.messageId = update.messageId;
        turn.status = 'historical';
      }
      return;
    }

    if (!['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) return;
    const turn = lastTurn || this.begin('');
    if (replay) turn.status = 'historical';

    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content?.type !== 'text' || !update.content.text) return;
      let item = turn.items.at(-1);
      if (item?.type !== 'answer' || item.messageId !== update.messageId) {
        item = { type: 'answer', id: 'item-' + ++this.sequence, messageId: update.messageId, text: '' };
        turn.items.push(item);
      }
      item.text += update.content.text;
      this.touch(turn, item);
      return;
    }

    let record = this.tools.get(update.toolCallId);
    if (!record) {
      const item = { type: 'tool', id: 'item-' + ++this.sequence, title: 'Tool', status: 'pending', text: '' };
      turn.items.push(item);
      record = { turn, item };
      this.tools.set(update.toolCallId, record);
    }
    const { item } = record;
    if (update.title !== undefined) item.title = update.title;
    if (update.status !== undefined && !terminalTools.has(item.status)) item.status = update.status;
    const outcome = update._meta?.orion?.toolOutcome;
    if (update.status === 'failed' && toolOutcomes.has(outcome)) item.outcome = outcome;
    if (update.content !== undefined) {
      item.text = update.content
        .filter(block => block.type === 'content' && block.content?.type === 'text')
        .map(block => block.content.text)
        .join('\n');
      const changes = update.content
        .filter(block => block.type === 'diff' && relativeFile(this.root, block.path))
        .filter(block => typeof block.newText === 'string' && (block.oldText === null || typeof block.oldText === 'string'));
      if (changes.length) item.changes = changes;
    }
    if (typeof update._meta?.orion?.diffUnavailable === 'string') {
      item.diffUnavailable = update._meta.orion.diffUnavailable;
    }
    this.touch(record.turn, item);
  }

  steering(turn, text, refs, detail) {
    const item = { type: 'steering', id: 'item-' + ++this.sequence, text, refs, detail };
    turn.items.push(item);
    this.touch(turn, item);
  }

  permission(call, pending, outcome) {
    this.update({ sessionUpdate: 'tool_call_update', ...call });
    const record = this.tools.get(call.toolCallId);
    if (!record) return;
    const { turn, item } = record;
    item.awaitingApproval = pending;
    if (outcome === 'rejected' && !terminalTools.has(item.status)) item.status = 'rejected';
    this.touch(turn, item);
  }

  changes(turn) {
    const rows = [];
    const latest = new Map();
    for (const item of turn.items) {
      for (const change of item.changes || []) {
        const file = relativeFile(this.root, change.path);
        const previous = latest.get(file);
        if (previous && previous.newText === change.oldText) {
          previous.newText = change.newText;
          continue;
        }
        const row = { ...change, id: item.id + ':' + rows.length, file };
        latest.set(file, row);
        rows.push(row);
      }
    }
    return rows.filter(row => row.oldText !== row.newText);
  }

  findChange(turnId, changeId) {
    const turn = this.turns.find(row => row.id === turnId);
    return turn && this.changes(turn).find(row => row.id === changeId);
  }

  read(full = false) {
    const entries = full
      ? this.turns.map(turn => [turn, turn.items])
      : [...this.dirty.entries()];
    const patches = entries.map(([turn, items]) => ({
      id: turn.id,
      text: turn.text,
      refs: turn.refs.map(({ id, label }) => ({ id, label })),
      status: turn.status,
      detail: turn.detail,
      changes: this.changes(turn).map(({ id, file }) => ({ id, file })),
      items: [...items].map(({ changes, messageId, refs, ...item }) => ({
        ...item,
        ...(refs ? { refs: refs.map(({ id, label }) => ({ id, label })) } : {}),
      })),
    }));
    this.dirty.clear();
    return patches;
  }
}

module.exports = { Transcript, relativeFile };

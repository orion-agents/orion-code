const { marked, Renderer } = require('marked');

const vscode = acquireVsCodeApi();
const find = id => document.getElementById(id);
const send = (type, values) => vscode.postMessage({ type, ...values });
const form = document.querySelector('form');
const draft = find('draft');
const transcript = find('transcript');
const turns = find('turns');
const rendered = new Map();
let scope;
let submission;
let composing = false;
let busy = false;

let pinned = true;

const markdown = new Renderer();
markdown.html = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const blocks = new Set([
  'A', 'BLOCKQUOTE', 'BR', 'CODE', 'DEL', 'EM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'LI',
  'OL', 'P', 'STRONG', 'TABLE', 'TBODY', 'TD', 'TH', 'THEAD', 'TR', 'UL',
]);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label, action, className) {
  const control = element('button', className, label);
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function copyButton(text) {
  const control = button('Copy', async () => {
    try {
      await navigator.clipboard.writeText(text);
      control.textContent = 'Copied';
    } catch {
      control.textContent = 'Could not copy';
    }
  });
  control.setAttribute('aria-label', 'Copy code');
  return control;
}

function appendMarkdown(target, source) {
  if (source.nodeType === Node.TEXT_NODE) {
    target.append(document.createTextNode(source.textContent));
    return;
  }
  if (source.nodeType !== Node.ELEMENT_NODE) return;
  if (source.tagName === 'PRE') {
    const code = source.textContent;
    const lang = source.firstElementChild?.className.match(/^language-([\w+#.-]+)/)?.[1];
    const wrapper = element('div', 'code-block');
    const header = element('div', 'code-header');
    header.append(element('span', undefined, lang || 'Code'), copyButton(code));
    const pre = element('pre');
    pre.tabIndex = 0;
    pre.append(element('code', undefined, code));
    wrapper.append(header, pre);
    target.append(wrapper);
    return;
  }
  if (source.tagName === 'INPUT' && source.type === 'checkbox') {
    target.append(document.createTextNode(source.checked ? '☑ ' : '☐ '));
    return;
  }
  if (!blocks.has(source.tagName)) return;
  const child = element(source.tagName.toLowerCase());
  if (source.tagName === 'A') {
    const href = source.getAttribute('href') || '';
    if (href.startsWith('#') || href.startsWith('//') || (
      /^[a-z][a-z\d+.-]*:/i.test(href) && !/^https?:\/\//i.test(href)
    )) {
      child.removeAttribute('href');
    } else if (href) {
      child.href = '#';
      child.title = href;
      child.addEventListener('click', event => {
        event.preventDefault();
        send('openLink', { href });
      });
    }
  }
  if (source.tagName === 'OL' && source.hasAttribute('start')) child.start = source.start;
  for (const nested of source.childNodes) appendMarkdown(child, nested);
  if (source.tagName === 'TABLE') {
    const scroller = element('div', 'table-scroll');
    scroller.tabIndex = 0;
    scroller.append(child);
    target.append(scroller);
  } else target.append(child);
}

function renderAnswer(row, text) {
  if (row.text === text) return;
  row.text = text;
  const parsed = new DOMParser().parseFromString(marked.parse(text, { renderer: markdown, gfm: true }), 'text/html');
  const fragment = document.createDocumentFragment();
  for (const node of parsed.body.childNodes) appendMarkdown(fragment, node);
  const children = [...fragment.childNodes];
  for (const [index, child] of children.entries()) {
    const existing = row.element.childNodes[index];
    if (!existing) row.element.append(child);
    else if (!existing.isEqualNode(child)) existing.replaceWith(child);
  }
  while (row.element.childNodes.length > children.length) row.element.lastChild.remove();
}

function contextRefs(refs, turn) {
  return refs.map(ref => {
    const item = element('li');
    item.append(button(ref.label, () => send('openRef', { id: ref.id, turn }), 'file-link'));
    if (!turn) {
      const remove = button('×', () => send('removeContext', { id: ref.id, key: scope }), 'remove');
      remove.setAttribute('aria-label', 'Remove ' + ref.label);
      item.append(remove);
    }
    return item;
  });
}

function makeGroup(row) {
  const host = element('section', 'tool-group');
  host.setAttribute('aria-label', 'Execution');
  const details = element('details');
  const summary = element('summary');
  const complete = element('ul');
  const active = element('ul');
  details.append(summary, complete);
  host.append(details, active);
  row.itemsHost.append(host);
  return { details, summary, complete, active };
}

const unavailable = {
  sensitive: 'Preview withheld for this file.',
  too_large: 'This file is too large to preview.',
  not_text: 'Preview is available for text files.',
  changed: 'The captured versions could not be verified.',
  expired: 'The change preview expired when the session closed.',
  limit: 'The change-preview limit for this turn was reached.',
};

function renderTool(row, item, groups) {
  if (!row.items.has(item.id)) {
    if (row.lastKind !== 'tool') row.group = makeGroup(row);
    const entry = element('li', 'tool');
    const label = element('span');
    const detail = element('small');
    entry.append(label, detail);
    row.items.set(item.id, { entry, label, detail, group: row.group });
    row.lastKind = 'tool';
  }
  const { entry, label, detail, group } = row.items.get(item.id);
  const status = item.awaitingApproval ? 'Waiting for approval' : ({
    completed: 'Done', pending: 'Starting', in_progress: 'Running', failed: 'Failed',
    rejected: 'Rejected', cancelled: 'Stopped',
  }[item.status] || item.status || '');
  label.textContent = item.title + (status ? ' · ' + status : '');
  detail.textContent = [item.text, unavailable[item.diffUnavailable]].filter(Boolean).join(' · ');
  detail.hidden = !detail.textContent;
  entry.classList.toggle('is-error', item.status === 'failed' || item.status === 'rejected');
  entry.classList.toggle('is-pending', item.awaitingApproval || item.status === 'in_progress' || item.status === 'pending');
  const parent = item.status === 'completed' && !item.awaitingApproval && !item.diffUnavailable
    ? group.complete : group.active;
  if (entry.parentElement !== parent) parent.append(entry);
  groups.add(group);
}

function turnRow(patch) {
  if (!rendered.has(patch.id)) {
    const article = element('article', 'turn');
    article.setAttribute('aria-label', 'Conversation turn');
    const question = element('section', 'question');
    question.setAttribute('aria-label', 'You');
    const text = element('p');
    const refs = element('ul');
    question.append(text, refs);
    const itemsHost = element('div');
    const changes = element('section', 'changes');
    const changesTitle = element('h3', undefined, 'Changes');
    const changeList = element('ul');
    changes.append(changesTitle, changeList);
    const status = element('p', 'turn-status');
    const restore = button('Restore to draft', () => send('restoreMessage', { id: patch.id, key: scope }));
    article.append(question, itemsHost, changes, status, restore);
    turns.append(article);
    rendered.set(patch.id, { question, text, refs, itemsHost, changes, changeList, status, restore, items: new Map() });
  }
  return rendered.get(patch.id);
}

function renderTurn(patch) {
  const row = turnRow(patch);
  if (row.text.textContent !== patch.text) row.text.textContent = patch.text;
  row.question.hidden = !patch.text;
  const refKey = patch.refs.map(ref => ref.id).join(',');
  if (row.refKey !== refKey) {
    row.refs.replaceChildren(...contextRefs(patch.refs, patch.id));
    row.refs.hidden = !patch.refs.length;
    row.refKey = refKey;
  }
  const groups = new Set();
  for (const item of patch.items) {
    if (item.type === 'tool') {
      renderTool(row, item, groups);
    } else if (item.type === 'steering') {
      if (row.items.has(item.id)) continue;
      const instruction = element('section', 'steering');
      instruction.append(element('small', undefined, item.detail || 'Steered'));
      instruction.append(element('p', undefined, item.text));
      if (item.refs?.length) {
        const refs = element('ul');
        refs.append(...contextRefs(item.refs, patch.id));
        instruction.append(refs);
      }
      row.itemsHost.append(instruction);
      row.items.set(item.id, { element: instruction });
      row.lastKind = 'steering';
    } else {
      if (!row.items.has(item.id)) {
        const answer = element('section', 'answer');
        answer.setAttribute('aria-label', 'Orion');
        row.itemsHost.append(answer);
        row.items.set(item.id, { element: answer });
        row.lastKind = 'answer';
      }
      renderAnswer(row.items.get(item.id), item.text);
    }
  }
  for (const group of groups) {
    const count = group.complete.childElementCount;
    group.summary.textContent = count === 1 ? '1 completed action' : count + ' completed actions';
    group.details.hidden = !count;
  }
  const changeKey = patch.changes.map(change => change.id + change.file).join(',');
  if (row.changeKey !== changeKey) {
    row.changeKey = changeKey;
    row.changeList.replaceChildren(...patch.changes.map(change => {
      const item = element('li');
      item.append(button(change.file, () => send('diff', { turn: patch.id, change: change.id }), 'file-link'));
      return item;
    }));
  }
  row.changes.hidden = !patch.changes.length;
  row.status.textContent = patch.detail || '';
  row.status.hidden = !patch.detail;
  row.restore.hidden = patch.status !== 'failed';
  row.status.classList.toggle('is-error', ['failed', 'interrupted'].includes(patch.status));
}

function updateSend() {
  const disabled = busy || Boolean(submission) || !draft.value.trim();
  find('send').disabled = disabled;
  find('steer').disabled = disabled;
}

function renderDraft(next) {
  if (scope !== next.key || !draft.value && !submission) {
    draft.value = next.text;
  }
  scope = next.key;
  const refs = find('refs');
  refs.replaceChildren(...contextRefs(next.refs));
  refs.hidden = !next.refs.length;
}

function scrollBottom() {
  transcript.scrollTop = transcript.scrollHeight;
  pinned = true;
  find('latest').hidden = true;
}

transcript.addEventListener('scroll', () => {
  pinned = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 36;
  find('latest').hidden = pinned;
});
find('latest').addEventListener('click', scrollBottom);
find('context').addEventListener('click', () => send('context'));
find('cancel').addEventListener('click', () => send('cancel'));
find('setup').addEventListener('click', () => send('setup'));

for (const id of ['model', 'permission']) {
  find(id).addEventListener('click', () => send('configure', { id, key: scope }));
}
find('resume-queue').addEventListener('click', () => send('resumeQueue', { key: scope }));
find('recover').addEventListener('click', () => send('recover', { key: scope }));
find('restore-unconfirmed').addEventListener('click', () => send('restoreUnconfirmed', { key: scope }));
find('steer').addEventListener('click', () => submit(true));

function submit(steer) {
  if (find('send').disabled || composing || !scope) return;
  submission = { key: scope, text: draft.value, requestId: crypto.randomUUID() };
  draft.value = '';
  find('refs').hidden = true;
  send('send', { ...submission, steer });
  updateSend();
}

form.addEventListener('submit', event => {
  event.preventDefault();
  submit(false);
});
draft.addEventListener('compositionstart', () => { composing = true; });
draft.addEventListener('compositionend', () => { composing = false; });
draft.addEventListener('input', () => {
  if (scope) send('draft', { key: scope, text: draft.value });
  updateSend();
});
draft.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !composing) {
    event.preventDefault();
    form.requestSubmit();
  }
});

window.addEventListener('message', ({ data }) => {
  if (data?.type === 'submission' && data.requestId === submission?.requestId) {
    if (!data.accepted && submission.key === scope && !draft.value) {
      draft.value = submission.text;
      find('refs').hidden = !find('refs').childElementCount;
    }
    submission = undefined;
    updateSend();
    return;
  }
  if (data?.type !== 'view') return;
  if (data.full) {
    rendered.clear();
    turns.replaceChildren();
  }
  const follow = pinned || data.full;
  for (const turn of data.turns) renderTurn(turn);
  if (data.draft) renderDraft(data.draft);
  find('empty').hidden = rendered.size > 0;
  const header = find('conversation-header');
  header.hidden = !data.title;
  find('title').textContent = data.title || '';
  find('folder').textContent = data.folder || '';
  const config = data.configOptions || [];
  for (const id of ['model', 'permission']) {
    const group = config.find(option => option.id === id);
    const current = group?.options.find(item => item.value === group.currentValue);
    const control = find(id);
    const label = current?.name || (id === 'model' ? data.model || 'Model' : 'Permissions');
    control.textContent = label + ' ▾';
    control.title = label;
    control.disabled = data.busy || data.phase !== 'idle';
  }
  const queue = data.queue || [];
  find('queue').hidden = !queue.length;
  find('queue-label').textContent = queue.length + ' queued' + (data.queuePaused ? ' · paused' : '');
  find('resume-queue').hidden = !data.queuePaused || data.needsRecovery;
  find('queue-items').replaceChildren(...queue.map(job => {
    const li = element('li');
    const text = element('span', 'queue-text', job.text);
    text.title = job.text;
    const remove = button('×', () => send('removeQueued', { id: job.id, key: scope }));
    remove.setAttribute('aria-label', 'Remove queued message');
    li.append(text, remove);
    return li;
  }));
  find('recover').hidden = !data.needsRecovery;
  find('restore-unconfirmed').hidden = data.needsRecovery || !data.hasUnconfirmed;
  find('activity').hidden = !data.message;
  const status = find('status');
  if (status.textContent !== data.message) status.textContent = data.message;
  find('spinner').hidden = data.phase === 'idle';
  find('setup').hidden = !data.needsSetup;
  const running = ['running', 'stopping'].includes(data.phase);
  find('cancel').hidden = !running;
  find('cancel').disabled = data.phase === 'stopping';
  find('send').textContent = running ? 'Queue' : '↑';
  find('send').title = running ? 'Queue for the next turn' : 'Send message';
  find('send').setAttribute('aria-label', find('send').title);
  find('steer').hidden = !data.canSteer;
  busy = data.busy || data.needsRecovery;
  updateSend();
  if (follow) scrollBottom();
});
send('ready');

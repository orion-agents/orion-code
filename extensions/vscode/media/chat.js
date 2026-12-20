const { marked, Renderer } = require('marked');

const vscode = acquireVsCodeApi();
const find = id => document.getElementById(id);
const send = (type, values) => vscode.postMessage({ type, ...values });
const form = document.querySelector('form');
const footer = document.querySelector('footer');
const draft = find('draft');
const resizeHandle = find('draft-resize');
const transcript = find('transcript');
const turns = find('turns');
const rendered = new Map();
let scope;
let submission;
let composing = false;
let busy = false;
let canSteer = false;
let queueEditor;
const steerShortcut = navigator.platform.startsWith('Mac') ? '⌘+Enter' : 'Ctrl+Enter';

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
    rejected: 'Rejected', cancelled: 'Stopped', blocked: 'Blocked', unknown: 'Outcome unknown', timed_out: 'Timed out',
  }[item.outcome || item.status] || item.status || '');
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
  find('send').disabled = busy || Boolean(submission) || !draft.value.trim();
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

const minimumDraftHeight = Number(resizeHandle.getAttribute('aria-valuemin'));
const savedHeight = vscode.getState()?.composerHeight;
let preferredDraftHeight = Number.isFinite(savedHeight) ? savedHeight : undefined;
let draftHeightLimit = minimumDraftHeight;
let drag;

function updateComposerLayout() {
  const historyTop = transcript.offsetTop;
  const remainingHeight = window.innerHeight - historyTop - footer.offsetHeight + draft.offsetHeight;
  draftHeightLimit = Math.max(minimumDraftHeight, Math.min(420, Math.floor(window.innerHeight / 2),
    remainingHeight - 72));
  draft.style.setProperty('--draft-height-limit', draftHeightLimit + 'px');
  const popoverSpace = Math.max(0, form.getBoundingClientRect().top - historyTop - 5);
  form.style.setProperty('--composer-popover-space', popoverSpace + 'px');
  resizeHandle.setAttribute('aria-valuemax', String(draftHeightLimit));
  resizeHandle.setAttribute('aria-valuenow', String(draft.offsetHeight));
  if (pinned) scrollBottom();
}

function applyDraftHeight() {
  draft.toggleAttribute('data-manual-height', preferredDraftHeight !== undefined);
  if (preferredDraftHeight === undefined) draft.style.removeProperty('--draft-height');
  else draft.style.setProperty('--draft-height', preferredDraftHeight + 'px');
  updateComposerLayout();
}

function setDraftHeight(height) {
  preferredDraftHeight = height === undefined ? undefined
    : Math.max(minimumDraftHeight, Math.min(draftHeightLimit, Math.round(height)));
  applyDraftHeight();
}

function saveDraftHeight() {
  vscode.setState({ ...vscode.getState(), composerHeight: preferredDraftHeight });
}

resizeHandle.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0) return;
  drag = { pointerId: event.pointerId, y: event.clientY, height: draft.offsetHeight };
  resizeHandle.setPointerCapture(event.pointerId);
});
resizeHandle.addEventListener('pointermove', event => {
  if (event.pointerId !== drag?.pointerId || (!drag.moved && event.clientY === drag.y)) return;
  drag.moved = true;
  setDraftHeight(drag.height + drag.y - event.clientY);
});
resizeHandle.addEventListener('lostpointercapture', event => {
  if (event.pointerId !== drag?.pointerId) return;
  if (drag.moved) saveDraftHeight();
  drag = undefined;
});
resizeHandle.addEventListener('dblclick', () => {
  setDraftHeight(undefined);
  saveDraftHeight();
});
resizeHandle.addEventListener('keydown', event => {
  const height = draft.offsetHeight;
  switch (event.key) {
    case 'ArrowUp': setDraftHeight(height + 16); break;
    case 'ArrowDown': setDraftHeight(height - 16); break;
    case 'Home': setDraftHeight(minimumDraftHeight); break;
    case 'End': setDraftHeight(draftHeightLimit); break;
    case 'Enter': setDraftHeight(undefined); break;
    default: return;
  }
  event.preventDefault();
  saveDraftHeight();
});

draft.style.setProperty('--draft-min-height', minimumDraftHeight + 'px');
applyDraftHeight();
const composerLayout = new ResizeObserver(updateComposerLayout);
composerLayout.observe(footer);
composerLayout.observe(find('conversation-header'));
window.addEventListener('resize', updateComposerLayout);

transcript.addEventListener('scroll', () => {
  pinned = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 36;
  find('latest').hidden = pinned;
});
find('latest').addEventListener('click', scrollBottom);
find('cancel').addEventListener('click', () => send('cancel', { key: scope }));
find('setup').addEventListener('click', () => send('setup'));
find('goal').addEventListener('click', () => send('goalMenu', { key: scope }));
find('new-session').addEventListener('click', () => {
  closePopover();
  send('newSession', { key: scope });
});

let popover;
let configurationState;
function closePopover(restoreFocus = false) {
  if (!popover) return;
  const { panel, trigger } = popover;
  panel.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
  popover = undefined;
  if (restoreFocus) trigger.focus();
}

for (const id of ['recent', 'context', 'configuration']) {
  const trigger = find(id);
  const panel = find(id + '-panel');
  trigger.addEventListener('click', () => {
    const open = popover?.trigger !== trigger;
    closePopover();
    if (!open) return;
    popover = { trigger, panel };
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    panel.querySelector('input, button:not(:disabled)')?.focus();
    if (id === 'configuration' && scope && configurationState?.canLoad) loadConfiguration();
  });
}
document.addEventListener('pointerdown', event => {
  if (popover && !popover.trigger.contains(event.target) && !popover.panel.contains(event.target)) closePopover();
});
document.addEventListener('focusin', event => {
  if (popover && !popover.trigger.contains(event.target) && !popover.panel.contains(event.target)) closePopover();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && popover) {
    closePopover(true);
    event.preventDefault();
  }
});
for (const action of ['editor', 'file']) {
  find('attach-' + action).addEventListener('click', () => {
    closePopover(true);
    send('context', { action, key: scope });
  });
}

let recent = [];
const recentFilter = find('filter-recent');
function renderRecent() {
  const query = recentFilter.value.trim().toLocaleLowerCase();
  const matches = recent.filter(row => [row.title, row.preview].some(value => value?.toLocaleLowerCase().includes(query)));
  const items = matches.map(row => {
    const control = button(row.title, () => {
      closePopover(true);
      send('resumeSession', { id: row.id, key: scope });
    });
    if (row.current) control.setAttribute('aria-current', 'true');
    const date = row.updated ? new Date(row.updated).toLocaleString() : '';
    const info = [row.current ? 'Current' : '', row.status, date].filter(Boolean).join(' · ');
    if (info) control.append(element('small', '', info));
    return control;
  });
  find('recent-items').replaceChildren(...(items.length ? items : [
    element('p', 'muted', query ? 'No matching conversations.' : 'No recent conversations in this folder.'),
  ]));
}
recentFilter.addEventListener('input', renderRecent);
renderRecent();

function loadConfiguration() {
  send('configure', { id: 'model', key: scope });
}

function renderConfiguration(data) {
  const config = data.configOptions || [];
  const panel = find('configuration-panel');
  const canLoad = data.setupState === 'unchecked' && data.phase === 'idle' && !data.busy;
  configurationState = { canLoad };
  const key = JSON.stringify([config, data.model, data.runtimeVersion, data.phase, data.busy, data.setupState]);
  if (panel.dataset.key === key) return;
  panel.dataset.key = key;
  const containsFocus = panel.contains(document.activeElement);
  const sections = config.filter(group => ['model', 'permission'].includes(group.id)).map(group => {
    const section = element('div', 'option-group');
    section.append(element('h2', '', group.name || (group.id === 'model' ? 'Model' : 'Permissions')));
    for (const item of group.options) {
      const selected = item.value === group.currentValue;
      const control = button(item.name, () => {
        closePopover(true);
        send('configure', { id: group.id, value: item.value, key: scope });
      });
      control.disabled = data.busy || data.phase !== 'idle';
      control.setAttribute('aria-pressed', String(selected));
      if (item.description) control.title = item.description;
      section.append(control);
    }
    return section;
  });
  const current = id => {
    const group = config.find(item => item.id === id);
    return group?.options.find(item => item.value === group.currentValue)?.name;
  };
  const model = current('model') || data.model;
  const settings = find('configuration');
  const detail = [model, current('permission')].filter(Boolean).join(' · ');
  settings.title = detail || 'Model and permissions';
  settings.setAttribute('aria-label', 'Model and permissions' + (detail ? ', ' + detail : ''));
  if (!sections.length && data.setupState === 'unchecked') {
    const load = button(data.busy || data.phase === 'connecting' ? 'Loading model and permissions…' : 'Load model and permissions', loadConfiguration);
    load.disabled = !canLoad;
    sections.push(load);
  } else if (data.setupState === 'ready' && sections.length < 2) {
    const unavailable = ['model', 'permission'].filter(id => !config.some(group => group.id === id));
    const missing = unavailable.map(id => id === 'model' ? 'model selection' : 'permissions').join(' or ');
    const runtime = data.runtimeVersion ? 'Orion CLI ' + data.runtimeVersion : 'This Orion CLI';
    sections.push(element('p', 'muted', runtime + ' does not provide ' + missing +
      ' to the editor. Use Orion CLI 0.5.2 or later.'));
  }
  if (config.length && ['running', 'stopping'].includes(data.phase)) {
    sections.push(element('p', 'muted', 'Change settings after the current turn ends.'));
  }
  if (data.setupState === 'missingCli') {
    sections.push(element('p', 'muted', 'Install the Orion CLI or set its full path in VS Code settings.'));
  } else {
    sections.push(button('Configure providers and models…', () => {
      closePopover(true);
      send('setup');
    }));
  }
  panel.replaceChildren(...sections);
  if (!panel.hidden && containsFocus) panel.querySelector('button:not(:disabled)')?.focus();
}

function renderApprovals(approvals) {
  const host = find('approvals');
  const key = JSON.stringify(approvals);
  if (key === host.dataset.key) return;
  host.dataset.key = key;
  const hadFocus = host.contains(document.activeElement);
  host.replaceChildren(...approvals.map(approval => {
    const section = element('section', 'approval');
    section.append(element('h2', '', 'Approval required'), element('p', '', approval.title));
    if (approval.reason) section.append(element('p', '', approval.reason));
    const actions = element('div', 'approval-actions');
    const respond = optionId => send('approval', { id: approval.id, optionId, key: scope });
    for (const option of approval.options) actions.append(button(option.name, () => respond(option.id)));
    actions.append(button('Cancel request', () => respond(null)));
    section.append(actions);
    return section;
  }));
  host.hidden = !approvals.length;
  if (hadFocus) (host.querySelector('button') || draft).focus();
}

for (const example of document.querySelectorAll('[data-prompt]')) {
  example.addEventListener('click', () => {
    draft.focus();
    if (draft.value.trim()) return;
    draft.value = example.dataset.prompt;
    draft.dispatchEvent(new Event('input'));
  });
}
find('resume-queue').addEventListener('click', () => send('resumeQueue', { key: scope }));
find('recover').addEventListener('click', () => send('recover', { key: scope }));
find('restore-unconfirmed').addEventListener('click', () => send('restoreUnconfirmed', { key: scope }));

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
  if (event.key !== 'Enter' || event.shiftKey || event.altKey ||
      event.isComposing || event.keyCode === 229 || composing) return;
  event.preventDefault();
  if (event.repeat) return;
  if ((event.ctrlKey || event.metaKey) && find('send').hidden) {
    if (canSteer) submit(true);
    return;
  }
  submit(false);
});

function queuedEditor(edit) {
  const values = { id: edit.id, key: scope };
  const row = element('div', 'queue-editor');
  const input = element('textarea');
  input.rows = 3;
  input.maxLength = draft.maxLength;
  input.value = edit.text;
  input.setAttribute('aria-label', 'Edit queued message');
  const save = button('Save', () => send('saveQueueEdit', { ...values, text: input.value }));
  const cancel = button('Cancel', () => send('cancelQueueEdit', values));
  const actions = element('div', 'queue-actions');
  actions.append(cancel, save);
  row.append(input, actions);
  save.disabled = !input.value.trim();
  input.addEventListener('input', () => {
    save.disabled = !input.value.trim();
    send('queueEditDraft', { ...values, text: input.value });
  });
  return { id: edit.id, scope, input, row, save, cancel };
}

function renderQueue(data, steerTurnId) {
  const queue = data.queue || [];
  const edit = data.queueEdit;
  const queueItems = find('queue-items');
  const key = JSON.stringify([scope, steerTurnId, edit?.id, queue]);
  find('queue').hidden = !queue.length;
  find('queue-label').textContent = queue.length + ' queued' + (data.queuePaused ? ' · paused' : '');
  const resume = find('resume-queue');
  resume.hidden = !data.queuePaused || data.needsRecovery;
  resume.disabled = data.busy || data.hasActiveTurn || Boolean(edit) || queue.some(job => job.delivery);
  if (queueEditor && queueEditor.id === edit?.id && queueEditor.scope === scope) {
    queueEditor.input.readOnly = Boolean(edit.saving);
    queueEditor.save.disabled = Boolean(edit.saving) || !queueEditor.input.value.trim();
    queueEditor.cancel.disabled = Boolean(edit.saving);
  }
  if (queueItems.dataset.key === key) return;
  queueItems.dataset.key = key;

  const previousEditor = queueEditor;
  const editingFocus = previousEditor?.row.contains(document.activeElement);
  queueEditor = !edit ? undefined : previousEditor?.id === edit.id && previousEditor.scope === scope
    ? previousEditor : queuedEditor(edit);
  queueItems.replaceChildren(...queue.map(job => {
    const li = element('li');
    if (queueEditor?.id === job.id) {
      li.append(queueEditor.row);
      return li;
    }
    const text = element('span', 'queue-text', job.text);
    text.title = job.text;
    const actions = element('span', 'queue-actions');
    const values = { id: job.id, key: scope };
    const steering = job.delivery === 'steering';
    if (!job.delivery) {
      const editButton = button('✎', () => send('startQueueEdit', values));
      editButton.title = 'Edit queued message';
      editButton.setAttribute('aria-label', editButton.title);
      editButton.disabled = Boolean(edit);
      actions.append(editButton);
    }
    if (job.delivery === 'unconfirmed') {
      const retry = button('Retry', () => send('retryQueued', values));
      retry.title = 'Return to the queue after checking whether the previous attempt was delivered';
      retry.setAttribute('aria-label', 'Return unconfirmed message to queue');
      text.textContent = 'Delivery unconfirmed · ' + job.text;
      actions.append(retry);
    } else if (steerTurnId || steering) {
      const steer = button(steering ? '…' : '↪', () => {
        draft.focus();
        send('steerQueued', { ...values, turnId: steerTurnId });
      });
      steer.disabled = steering;
      steer.title = steering ? 'Steering…' : 'Steer current turn';
      steer.setAttribute('aria-label', steer.title);
      actions.append(steer);
    }
    const remove = button('×', () => send('removeQueued', values));
    remove.setAttribute('aria-label', 'Remove queued message');
    remove.disabled = steering;
    actions.append(remove);
    li.append(text, actions);
    return li;
  }));
  if (queueEditor && (queueEditor !== previousEditor || editingFocus)) queueEditor.input.focus();
  else if (editingFocus) draft.focus();
}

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
  if (data.draft && scope !== data.draft.key) closePopover();
  if (data.draft) renderDraft(data.draft);
  const newRecent = data.recent || [];
  if (JSON.stringify(recent) !== JSON.stringify(newRecent)) {
    recent = newRecent;
    const items = find('recent-items');
    const hadFocus = items.contains(document.activeElement);
    renderRecent();
    if (hadFocus) recentFilter.focus();
  }
  const background = recent.filter(row => !row.current && row.status).length;
  const history = find('recent');
  history.classList.toggle('has-background', background > 0);
  history.title = background ? 'Recent conversations · ' + background + ' in background' : 'Recent conversations';
  history.setAttribute('aria-label', history.title);
  find('new-session').disabled = data.busy;
  find('empty').hidden = rendered.size > 0;
  const title = find('title');
  title.textContent = data.title || 'New conversation';
  title.title = title.textContent;
  const folder = find('folder');
  const phase = data.approvals?.length ? 'Needs approval' :
    ({ connecting: 'Connecting', running: 'Running', stopping: 'Stopping' }[data.phase]);
  folder.textContent = [data.folder || 'No folder selected', phase].filter(Boolean).join(' · ');
  folder.title = folder.textContent;
  find('attach-editor').disabled = !data.canAttachEditor;
  const refCount = find('refs').childElementCount;
  const context = find('context');
  context.textContent = refCount ? '＋' + refCount : '＋';
  context.setAttribute('aria-label', refCount ? 'Add context, ' + refCount + ' attached' : 'Add context');
  renderConfiguration(data);
  renderApprovals(data.approvals || []);
  const steerTurnId = data.busy ? undefined : data.steerTurnId;
  canSteer = Boolean(steerTurnId);
  renderQueue(data, steerTurnId);
  find('recover').hidden = !data.needsRecovery;
  find('restore-unconfirmed').hidden = data.needsRecovery || !data.hasUnconfirmed;
  find('activity').hidden = !data.message;
  const status = find('status');
  if (status.textContent !== data.message) status.textContent = data.message;
  find('spinner').hidden = data.phase === 'idle';
  find('setup').hidden = data.setupState !== 'needsSetup';
  find('onboarding').hidden = rendered.size > 0 && !['needsSetup', 'missingCli'].includes(data.setupState);
  find('setup-status').textContent = ({
    needsSetup: 'Configure a provider and model to start a conversation.',
    missingCli: 'Install the Orion CLI or set its full path in VS Code settings.',
    noFolder: 'Open a local folder in VS Code to get started.',
    unchecked: 'Orion connects when you send a message or load conversation options.',
    ready: 'Connected to Orion.',
  })[data.setupState] || '';
  const goalControl = find('goal');
  goalControl.disabled = data.busy || data.goalSupported === false;
  goalControl.title = data.goalSupported === false ? 'Update Orion CLI to use Goal controls' : 'Goal controls';
  const goalSummary = find('goal-summary');
  const goal = data.goal;
  goalSummary.hidden = !goal;
  if (goal) {
    const budget = goal.tokenBudget ? ` / ${goal.tokenBudget.toLocaleString()}` : '';
    const time = goal.timeBudgetMs ? ` · ${Math.round(goal.timeUsedMs / 1000)} / ${Math.round(goal.timeBudgetMs / 1000)} s` : '';
    goalSummary.textContent = `Goal · ${goal.status} · ${goal.tokensUsed.toLocaleString()}${budget} tokens${time} · ${goal.objective}`;
    goalSummary.title = [goalSummary.textContent, goal.stopReason].filter(Boolean).join('\n');
  }
  find('cancel').hidden = !data.hasActiveTurn;
  find('cancel').disabled = data.phase === 'stopping';
  const sendControl = find('send');
  const queueing = data.hasActiveTurn || Boolean(data.queue?.length);
  sendControl.hidden = data.hasActiveTurn;
  sendControl.title = queueing ? 'Queue message' : 'Send message';
  sendControl.setAttribute('aria-label', sendControl.title);
  const enterAction = queueing ? 'Enter to queue' : 'Enter to send';
  const steerHint = canSteer ? ' · ' + steerShortcut + ' to steer' : '';
  find('composer-hint').textContent = enterAction + steerHint + ' · Shift+Enter for a new line';
  busy = data.busy || data.needsRecovery;
  updateSend();
  if (follow) scrollBottom();
});
send('ready');

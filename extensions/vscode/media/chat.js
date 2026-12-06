(() => {
  const vscode = acquireVsCodeApi();
  const find = id => document.getElementById(id);
  const draft = find('draft');
  const transcript = find('transcript');
  const rendered = [];
  const persist = () => vscode.setState({ draft: draft.value });
  draft.value = vscode.getState()?.draft || '';
  draft.addEventListener('input', persist);

  for (const id of ['new', 'resume', 'setup', 'cancel']) {
    find(id).addEventListener('click', () => vscode.postMessage({ type: id }));
  }

  const form = document.querySelector('form');
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!find('send').disabled && draft.value.trim()) vscode.postMessage({ type: 'send', text: draft.value });
  });
  draft.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  window.addEventListener('message', ({ data }) => {
    if (data.acceptedDraft !== undefined) {
      if (draft.value === data.acceptedDraft) {
        draft.value = '';
        persist();
      }
      return;
    }
    const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
    find('folder').textContent = data.folder || '';
    find('folder').hidden = !data.folder;
    find('status').textContent = data.status;
    for (const id of ['send', 'new', 'resume']) find(id).disabled = data.busy;
    find('cancel').hidden = !data.canCancel;

    while (rendered.length > data.entries.length) rendered.pop().article.remove();
    for (const [index, entry] of data.entries.entries()) {
      let row = rendered[index];
      if (!row) {
        const article = document.createElement('article');
        const title = document.createElement('strong');
        const body = document.createElement('p');
        article.append(title, body);
        transcript.append(article);
        row = { article, title, body };
        rendered.push(row);
      }
      const title = entry.kind === 'tool'
        ? entry.title + ' · ' + entry.status.replaceAll('_', ' ')
        : entry.kind === 'user' ? 'You' : 'Orion';
      if (row.title.textContent !== title) row.title.textContent = title;
      if (row.body.textContent !== entry.text) row.body.textContent = entry.text;
      row.title.classList.toggle('meta', entry.kind === 'tool');
      row.body.hidden = !entry.text;
    }
    if (atBottom) transcript.scrollTop = transcript.scrollHeight;
  });
  vscode.postMessage({ type: 'ready' });
})();

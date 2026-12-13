const { randomBytes } = require('node:crypto');
const { Uri } = require('vscode');

function chatHtml(webview, extension) {
  const nonce = randomBytes(16).toString('base64');
  const asset = (directory, name) => webview.asWebviewUri(Uri.joinPath(extension, directory, name));
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${asset('media', 'chat.css')}">
  <title>Orion Code</title>
</head>
<body>
  <header id="conversation-header">
    <div class="session-row">
      <div class="session-info"><h1 id="title">New conversation</h1><p id="folder"></p></div>
      <button type="button" id="new-session" title="New conversation" aria-label="New conversation">＋</button>
      <button type="button" id="recent" title="Recent conversations" aria-label="Recent conversations" aria-expanded="false" aria-controls="recent-panel">◷</button>
    </div>
    <section class="popover" id="recent-panel" aria-label="Recent conversations" hidden>
      <label class="sr-only" for="filter-recent">Search recent conversations</label>
      <input type="search" id="filter-recent" placeholder="Search conversations…">
      <div id="recent-items"></div>
    </section>
  </header>
  <main id="transcript" aria-label="Conversation" tabindex="0">
    <div id="onboarding" hidden>
      <p id="setup-status"></p>
      <button type="button" id="setup" hidden>Configure model</button>
    </div>
    <section id="empty">
      <img aria-hidden="true" alt="" src="${asset('media', 'orion.svg')}">
      <h1>Work with Orion</h1>
      <p>Ask about your code or describe a change.</p>
      <div class="examples" aria-label="Example prompts">
        <button type="button" data-prompt="Explain this file in plain English.">Explain a file</button>
        <button type="button" data-prompt="Review this code and point out concrete problems.">Review code</button>
        <button type="button" data-prompt="Write a small test for this code.">Write a test</button>
      </div>
    </section>
    <section id="turns" aria-label="Conversation turns"></section>
    <section id="approvals" aria-label="Tool permissions" hidden></section>
  </main>
  <footer>
    <button type="button" id="latest" hidden>↓ Latest</button>
    <div id="activity" hidden><span id="spinner" aria-hidden="true" hidden></span><p id="status" role="status"></p></div>
    <p id="goal-summary" hidden></p>
    <section id="queue" aria-label="Queued messages" hidden>
      <div class="queue-header"><span id="queue-label"></span><button type="button" id="resume-queue" hidden>Resume</button></div>
      <ul id="queue-items"></ul>
    </section>
    <button type="button" id="recover" hidden>Reopen conversation</button>
    <button type="button" id="restore-unconfirmed" hidden>Restore unconfirmed message</button>
    <form>
      <div id="draft-resize" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Resize message input"
        aria-controls="draft" aria-valuemin="35" aria-valuenow="35" title="Drag to resize · Double-click to reset"></div>
      <ul id="refs" aria-label="Attached context" hidden></ul>
      <label class="sr-only" for="draft">Message to Orion</label>
      <textarea id="draft" rows="1" placeholder="Ask Orion…" maxlength="64000" aria-describedby="composer-hint"></textarea>
      <div class="composer-actions">
        <button type="button" id="context" title="Add context" aria-label="Add context" aria-expanded="false" aria-controls="context-panel">＋</button>
        <button type="button" id="configuration" aria-label="Model and permissions" aria-expanded="false" aria-controls="configuration-panel">Model · Access ▾</button>
        <button type="button" id="goal" title="Goal controls">Goal</button>
        <div class="send-actions">
          <button id="cancel" type="button" aria-label="Stop response" title="Stop response" hidden>■</button>
          <button id="send" type="submit" aria-label="Send message" title="Send message">↑</button>
        </div>
      </div>
      <section class="popover composer-popover" id="context-panel" aria-label="Add context" hidden>
        <button type="button" id="attach-editor">Use active file or selection</button>
        <button type="button" id="attach-file">Choose a file…</button>
      </section>
      <section class="popover composer-popover" id="configuration-panel" aria-label="Conversation options" hidden></section>
    </form>
    <p id="composer-hint">Enter to send · Shift+Enter for a new line</p>
  </footer>
  <script nonce="${nonce}" src="${asset('dist', 'chat.js')}"></script>
</body>
</html>`;
}

module.exports = { chatHtml };

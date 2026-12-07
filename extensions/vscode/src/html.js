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
  <header id="conversation-header" hidden>
    <h1 id="title"></h1><p id="folder"></p>
  </header>
  <main id="transcript" aria-label="Conversation" tabindex="0">
    <section id="empty">
      <img aria-hidden="true" alt="" src="${asset('media', 'orion.svg')}">
      <h1>Work with Orion</h1>
      <p>Ask about your code or describe a change.</p>
    </section>
    <section id="turns" aria-label="Conversation turns"></section>
  </main>
  <footer>
    <button type="button" id="latest" hidden>↓ Latest</button>
    <div id="activity" hidden><span id="spinner" aria-hidden="true" hidden></span><p id="status" role="status"></p></div>
    <section id="queue" aria-label="Queued messages" hidden>
      <div class="queue-header"><span id="queue-label"></span><button type="button" id="resume-queue" hidden>Resume</button></div>
      <ul id="queue-items"></ul>
    </section>
    <button type="button" id="recover" hidden>Reopen conversation</button>
    <button type="button" id="restore-unconfirmed" hidden>Restore unconfirmed message</button>
    <form>
      <ul id="refs" aria-label="Attached context" hidden></ul>
      <label class="sr-only" for="draft">Message to Orion</label>
      <textarea id="draft" rows="1" placeholder="Ask Orion…" maxlength="64000"></textarea>
      <div class="composer-actions">
        <button type="button" id="context" title="Add context" aria-label="Add context">＋</button>
        <button type="button" id="permission" class="picker" aria-label="Change permissions">Permissions</button>
        <button type="button" id="model" class="picker" aria-label="Change model">Model</button>
        <button type="button" id="setup" hidden>Configure model</button>
        <button id="send" type="submit" aria-label="Send message" title="Send message">↑</button>
        <button type="button" id="steer" title="Append to the running turn" hidden>Steer</button>
        <button id="cancel" type="button" aria-label="Stop response" title="Stop response" hidden>■</button>
      </div>
    </form>
  </footer>
  <script nonce="${nonce}" src="${asset('dist', 'chat.js')}"></script>
</body>
</html>`;
}

module.exports = { chatHtml };

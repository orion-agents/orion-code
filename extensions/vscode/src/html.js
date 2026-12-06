const { randomBytes } = require('node:crypto');
const { Uri } = require('vscode');

function chatHtml(webview, extension) {
  const nonce = randomBytes(16).toString('base64');
  const asset = name => webview.asWebviewUri(Uri.joinPath(extension, 'media', name));
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ' + webview.cspSource + '; script-src \'nonce-' + nonce + '\';">',
    '<link rel="stylesheet" href="' + asset('chat.css') + '"><title>Orion Code</title></head>',
    '<body><header><span id="folder"></span><nav aria-label="Session">',
    '<button type="button" id="new">New</button><button type="button" id="resume">Resume</button>',
    '<button type="button" id="setup">Configure model</button></nav></header>',
    '<main id="transcript" aria-label="Conversation" tabindex="0"></main>',
    '<form><p id="status" role="status"></p>',
    '<label class="sr-only" for="draft">Message to Orion</label>',
    '<textarea id="draft" rows="3" placeholder="Ask Orion about this project…" required maxlength="64000"></textarea>',
    '<div class="actions"><button type="button" id="cancel" hidden>Cancel</button><button id="send" type="submit">Send</button></div></form>',
    '<script nonce="' + nonce + '" src="' + asset('chat.js') + '"></script></body></html>',
  ].join('');
}

module.exports = { chatHtml };

# Orion Code for VS Code

Open Orion Code from the Activity Bar in a trusted local folder to use the Orion Code coding agent.

1. Install a supported Node.js version (22.12+, 24, or 26) and run `npm install -g @orion-agents/orion-code`.
2. Run **Orion Code: Configure Models** to add or edit a provider and model in VS Code. Enter an API key in the masked input to store it in VS Code SecretStorage, or select an environment variable. Orion stores only the variable reference in its YAML profile when an API key is entered in VS Code. To share that credential with the CLI outside VS Code, use an environment variable in the [Orion CLI environment file](https://github.com/orion-agents/orion-code/blob/main/docs/cli-guide.md).
3. Open the Orion Code view and send a message. Use **Add context** to attach a file or run **Orion Code: Add Selection to Chat** from the editor. Review the attached context before sending.

If the extension cannot find Orion on PATH, set `orion.executable` to the absolute path of the installed command in user settings. Restart VS Code after changing the environment. The **Show Diagnostics** command opens the extension's Output channel.

The conversation streams Markdown and groups completed tool actions. Running tools, errors, and permission requests remain visible. Use the side bar's **Recent conversations** action to resume a chat with its draft and context.

The chat works with Orion CLI 0.5.0 or newer. With CLI 0.5.1 or newer, successful text edits and newly written text files can open in the VS Code Diff editor from **Changes**. Diff shows the edits made by that turn, including when the file already contained uncommitted changes. The diff snapshots are available until the session connection closes.

Orion runs locally in the selected folder and uses the same model configuration as the CLI. For multi-root workspaces, select the desired folder when starting a new conversation.

## Conversation controls

Drag the handle at the top of the message input to adjust its height. Double-click the handle to restore automatic sizing.

Press Enter to send and Shift+Enter for a new line. During an active response, Enter queues the message for the next turn. Press Command+Enter on macOS or Ctrl+Enter on Windows and Linux to append the draft to the active turn when the shortcut appears below the input. Click **Steer current turn** (↪) on a queued message to append it to the active turn.

Use **Edit queued message** (✎) to change a pending message in place. The queue waits for you to save or cancel. After restarting VS Code, Orion restores the conversation's pending messages in a paused queue. Click **Resume** to send them in order. If delivery of a message could not be confirmed, check the conversation before returning that message to the queue or removing it.

Open **Recent conversations** in the chat header to search by title or recent prompt and see background work that is running or waiting for approval. Use **New conversation** to start in the current folder.

Open **Model and permissions** in the composer to select a configured model or choose **Ask before sensitive actions**, **Read only**, or **Allow workspace actions**. These controls and steering require Orion CLI 0.5.2 or later. The model is saved with the conversation. The permission choice applies to the current connection and can be changed between turns. When Orion requests an approval, respond in that conversation.

Open **Goal** in the composer to start, inspect, pause, resume, set a budget, or clear a goal. Goals belong to the current conversation and use Orion's persistent Goal runtime. The composer also accepts `/goal`, `/goal <objective>`, `/goal pause`, `/goal resume`, `/goal budget`, and `/goal clear`. In-editor setup and Goal controls require an Orion CLI that advertises those capabilities.

## Build a VSIX

From this directory, run `npm ci`, `npm test`, and
`npx --yes @vscode/vsce package --no-dependencies`. The packaging command bundles the ACP client and Markdown renderer.

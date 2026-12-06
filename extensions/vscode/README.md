# Orion Code for VS Code

Open Orion Code from the Activity Bar in a trusted local folder to use the Orion Code coding agent.

1. Install a supported Node.js version (22.12+, 24, or 26) and run `npm install -g @orion-agents/orion-code@0.5.0`.
2. Run **Orion Code: Configure Model** to set up a provider, or run `orion init` in a terminal. Orion uses the environment variable referenced by your provider configuration. Make it available to the VS Code process or configure the [Orion CLI environment file](https://github.com/orion-agents/orion-code/blob/main/docs/cli-guide.md).
3. Open the Orion Code view and send a message. The view streams the reply and displays tool activity. VS Code prompts when Orion requests tool permission.

If the extension cannot find Orion on PATH, set `orion.executable` to the absolute path of the installed command in user settings. Restart VS Code after changing the environment. The **Show Diagnostics** command opens the extension's Output channel.

The extension can start a new conversation, restore the last conversation for a workspace folder, send a selection, and cancel a running turn. It runs Orion locally in the selected folder and uses the same model configuration as the CLI. For multi-root workspaces, select the desired folder when prompted. Use the desktop extension with local folders.

## Build a VSIX

From this directory, run `npm ci`, `npm test`, and
`npx --yes @vscode/vsce package --no-dependencies`. The packaging command bundles the ACP SDK into the extension.

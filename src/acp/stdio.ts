import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AuthMethod,
  type ClientCapabilities,
} from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';

import { DISPLAY_NAME, PRODUCT_ID } from '../product/identity';
import { PACKAGE_VERSION } from '../product/version';
import { AcpSessions } from './sessions';

const WORKSPACE_REVIEW_CAPABILITY = 'orion-vscode-diff';

function authMethods(capabilities: ClientCapabilities | undefined): AuthMethod[] {
  // The ACP Registry validator still opts in through the original capability key.
  const terminal =
    capabilities?.auth?.terminal === true || capabilities?._meta?.['terminal-auth'] === true;
  return terminal
    ? [
        {
          id: 'orion-init',
          name: 'Set up Orion Code',
          description: 'Configure a model and its API key environment variable in a terminal.',
          type: 'terminal',
          args: ['init'],
        },
      ]
    : [];
}

/** Own stdout for ACP frames for the lifetime of this CLI subcommand. */
export async function runAcpStdio(): Promise<void> {
  const stdout = process.stdout;
  const originalWrite = stdout.write;
  const output = new Writable({
    write: (chunk, encoding, callback) => originalWrite.call(stdout, chunk, encoding, callback),
  });
  stdout.write = process.stderr.write.bind(process.stderr);

  const sessions = new AcpSessions();
  let workspaceReviews = false;
  try {
    const app = agent()
      .onRequest('initialize', ({ params }) => {
        workspaceReviews = params.clientCapabilities?._meta?.[WORKSPACE_REVIEW_CAPABILITY] === true;
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: PRODUCT_ID, title: DISPLAY_NAME, version: PACKAGE_VERSION },
          agentCapabilities: {
            loadSession: true,
            ...(workspaceReviews ? { _meta: { [WORKSPACE_REVIEW_CAPABILITY]: true } } : {}),
          },
          authMethods: authMethods(params.clientCapabilities),
        };
      })
      .onRequest('session/new', async ({ params, client, signal }) => {
        const session = await sessions.open(params, client, signal, undefined, workspaceReviews);
        return {
          sessionId: session.id,
          ...(session.model ? { _meta: { orion: { model: session.model } } } : {}),
        };
      })
      .onRequest('session/load', async ({ params, client, signal }) => {
        const session = await sessions.open(
          params,
          client,
          signal,
          params.sessionId,
          workspaceReviews
        );
        return session.model ? { _meta: { orion: { model: session.model } } } : {};
      })
      .onRequest('session/prompt', ({ params, signal }) =>
        sessions.get(params.sessionId).prompt(params.prompt, signal)
      )
      .onNotification('session/cancel', ({ params }) => sessions.cancel(params.sessionId));

    const connection = app.connect(
      ndJsonStream(
        Writable.toWeb(output),
        Readable.toWeb(process.stdin) as unknown as Parameters<typeof ndJsonStream>[1]
      )
    );
    const close = () => connection.close();
    stdout.on('error', close);
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    try {
      await connection.closed;
    } finally {
      process.removeListener('SIGINT', close);
      process.removeListener('SIGTERM', close);
      stdout.removeListener('error', close);
    }
  } finally {
    try {
      await sessions.shutdown();
    } finally {
      stdout.write = originalWrite;
    }
  }
}

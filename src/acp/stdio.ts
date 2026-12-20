import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AuthMethod,
  type ClientCapabilities,
} from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';

import { DISPLAY_NAME, PRODUCT_ID } from '../product/identity';
import { PACKAGE_VERSION } from '../product/version';
import {
  listModelProfileSettings,
  saveModelProfileSettings,
} from '../services/model-profile-settings';
import { redactTraceText } from '../services/redaction';
import { AcpSessions } from './sessions';

const WORKSPACE_REVIEW_CAPABILITY = 'orion-vscode-diff';
const MODEL_SETUP_CAPABILITY = 'orion-model-setup';
const GOAL_CAPABILITY = 'orion-goal';

async function profileSettings<T>(action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw RequestError.invalidRequest(
      undefined,
      redactTraceText(
        error instanceof Error ? error.message : 'Could not update model settings'
      ).slice(0, 512)
    );
  }
}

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
  let modelSetup = false;
  let goalControls = false;
  try {
    const app = agent()
      .onRequest('initialize', ({ params }) => {
        workspaceReviews = params.clientCapabilities?._meta?.[WORKSPACE_REVIEW_CAPABILITY] === true;
        modelSetup = params.clientCapabilities?._meta?.[MODEL_SETUP_CAPABILITY] === true;
        goalControls = params.clientCapabilities?._meta?.[GOAL_CAPABILITY] === true;
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: PRODUCT_ID, title: DISPLAY_NAME, version: PACKAGE_VERSION },
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true },
            ...(workspaceReviews || modelSetup || goalControls
              ? {
                  _meta: {
                    ...(workspaceReviews
                      ? { [WORKSPACE_REVIEW_CAPABILITY]: true, 'orion-steer': true }
                      : {}),
                    ...(modelSetup ? { [MODEL_SETUP_CAPABILITY]: true } : {}),
                    ...(goalControls ? { [GOAL_CAPABILITY]: true } : {}),
                  },
                }
              : {}),
          },
          authMethods: authMethods(params.clientCapabilities),
        };
      })
      .onRequest('session/new', async ({ params, client, signal }) => {
        const session = await sessions.open(
          params,
          client,
          signal,
          undefined,
          workspaceReviews,
          goalControls
        );
        return {
          sessionId: session.id,
          ...(session.model
            ? { configOptions: session.configOptions(), _meta: { orion: { model: session.model } } }
            : {}),
        };
      })
      .onRequest('session/load', async ({ params, client, signal }) => {
        const session = await sessions.open(
          params,
          client,
          signal,
          params.sessionId,
          workspaceReviews,
          goalControls
        );
        return session.model
          ? { configOptions: session.configOptions(), _meta: { orion: { model: session.model } } }
          : {};
      })
      .onRequest('session/prompt', ({ params, signal }) =>
        sessions.get(params.sessionId).prompt(params.prompt, signal)
      )
      .onRequest('session/set_config_option', async ({ params }) => ({
        configOptions: await sessions
          .get(params.sessionId)
          .configure(params.configId, params.value),
      }))
      .onRequest(
        '_orion/model_config/list',
        () => ({}),
        () => {
          if (!modelSetup) throw RequestError.methodNotFound('_orion/model_config/list');
          return profileSettings(listModelProfileSettings);
        }
      )
      .onRequest(
        '_orion/model_config/save',
        raw => {
          const value = raw as Record<string, unknown> | null;
          const { id, model, providerId, baseUrl, keyVariable, makeDefault } = value ?? {};
          if (
            typeof id !== 'string' ||
            typeof model !== 'string' ||
            typeof providerId !== 'string' ||
            typeof baseUrl !== 'string' ||
            [id, model, providerId, baseUrl].some(
              text => text.length > 2048 || /[\u0000-\u001f]/u.test(text)
            ) ||
            (keyVariable !== undefined &&
              (typeof keyVariable !== 'string' || keyVariable.length > 256)) ||
            typeof makeDefault !== 'boolean'
          )
            throw RequestError.invalidParams(undefined, 'Invalid model profile');
          return { id, model, providerId, baseUrl, keyVariable, makeDefault };
        },
        async ({ params, signal }) => {
          if (!modelSetup) throw RequestError.methodNotFound('_orion/model_config/save');
          await profileSettings(() => saveModelProfileSettings(params, signal));
          return {};
        }
      )
      .onRequest(
        '_orion/goal',
        raw => {
          const value = raw as Record<string, unknown> | null;
          if (typeof value?.sessionId !== 'string') {
            throw RequestError.invalidParams(undefined, 'Invalid Goal command');
          }
          if (
            typeof value.objective === 'string' &&
            value.objective.trim() &&
            value.objective.length <= 4000
          ) {
            return { sessionId: value.sessionId, objective: value.objective.trim() };
          }
          if (typeof value.command === 'string' && value.command.length <= 4200) {
            return { sessionId: value.sessionId, command: value.command };
          }
          throw RequestError.invalidParams(undefined, 'Invalid Goal command');
        },
        ({ params }) => {
          if (!goalControls) throw RequestError.methodNotFound('_orion/goal');
          return sessions.get(params.sessionId).goal(params);
        }
      )
      .onRequest(
        '_orion/steer',
        raw => {
          const input = raw as Record<string, unknown> | null;
          if (
            typeof input?.sessionId !== 'string' ||
            typeof input.turnId !== 'string' ||
            typeof input.text !== 'string' ||
            input.text.length > 64000
          ) {
            throw RequestError.invalidParams(undefined, 'Invalid steering message');
          }
          return { sessionId: input.sessionId, turnId: input.turnId, text: input.text };
        },
        ({ params }) => {
          sessions.get(params.sessionId).steer(params.turnId, params.text);
          return {};
        }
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

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type ServerResponse } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { findCommand } from '../src/commands';
import { createProductUiRuntime } from '../src/runtime/product-bootstrap';
import { LLMService } from '../src/services/llm';
import { ProviderResilienceCoordinator } from '../src/services/provider-resilience';

interface RequestPayload {
  model: string;
  max_tokens: number;
  reasoning_effort?: string;
  stream?: boolean;
}

async function providerFixture(respond: (body: RequestPayload, response: ServerResponse) => void) {
  const calls: Array<RequestPayload & { authorization?: string }> = [];
  const server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => (raw += chunk));
    request.on('end', () => {
      const body = JSON.parse(raw) as RequestPayload;
      calls.push({ ...body, authorization: request.headers.authorization });
      respond(body, response);
    });
  });
  await new Promise<void>(listen => server.listen(0, '127.0.0.1', listen));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing provider fixture address');
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    calls,
    async close() {
      const closed = new Promise<void>(done => server.close(() => done()));
      server.closeAllConnections();
      await closed;
    },
  };
}

describe('provider fallback resilience', () => {
  it('switches the actual request model once and records exact fallback usage', async () => {
    const llm = new LLMService({
      apiKey: 'test-key',
      model: 'primary-model',
      fallbackModel: 'fallback-model',
    });
    llm.resilience = new ProviderResilienceCoordinator({
      maxTotalAttempts: 3,
      baseDelayMs: 0,
      maxDelayMs: 0,
    });

    const create = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('rate limit'), { status: 429 }))
      .mockResolvedValueOnce({
        id: 'fallback-request',
        model: 'fallback-model',
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      });
    (llm as any).client = { chat: { completions: { create } } };

    const response = await llm.chat([{ role: 'user', content: 'hello' }]);

    expect(response).toMatchObject({ content: 'ok', model: 'fallback-model' });
    expect(create.mock.calls.map(call => call[0].model)).toEqual([
      'primary-model',
      'fallback-model',
    ]);
    expect(llm.getLastRequestDiagnostics()).toMatchObject({
      fallbackTriggered: true,
      fallbackFromModel: 'primary-model',
      fallbackToModel: 'fallback-model',
      finalModel: 'fallback-model',
      usingFallback: true,
    });
  });

  it('sends each configured effort to its actual HTTP route at startup and after /model', async () => {
    const primary = await providerFixture((_body, response) => {
      response
        .writeHead(529, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'fixture overloaded' } }));
    });
    const fallback = await providerFixture((body, response) => {
      const message = { content: 'fallback reply' };
      const completion = { id: 'fixture', model: body.model };
      if (body.stream) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = {
          ...completion,
          choices: [{ index: 0, delta: message, finish_reason: 'stop' }],
        };
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          ...completion,
          choices: [{ index: 0, message, finish_reason: 'stop' }],
        })
      );
    });
    const root = mkdtempSync(join(tmpdir(), 'orion-effort-http-'));
    const previousConfigRoot = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = root;
    let runtime: Awaited<ReturnType<typeof createProductUiRuntime>> | undefined;
    try {
      writeFileSync(
        join(root, 'orion.yaml'),
        JSON.stringify({
          providers: [
            {
              id: 'primary',
              baseUrl: primary.url,
              apiKey: 'fixture-primary',
              protocol: 'openai-completions',
            },
            {
              id: 'fallback',
              baseUrl: fallback.url,
              apiKey: 'fixture-fallback',
              protocol: 'openai-completions',
            },
          ],
          defaultModel: 'one',
          fallbackModel: 'backup',
          models: [
            {
              id: 'one',
              model: 'same-wire-name',
              provider: 'primary',
              contextWindow: 32_768,
              maxOutputTokens: 512,
              reasoningEffort: { supportedLevels: ['low'], defaultLevel: 'low' },
            },
            {
              id: 'two',
              model: 'another-wire-name',
              provider: 'primary',
              contextWindow: 65_536,
              maxOutputTokens: 768,
              reasoningEffort: { supportedLevels: ['medium'], defaultLevel: 'medium' },
            },
            {
              id: 'backup',
              model: 'same-wire-name',
              provider: 'fallback',
              contextWindow: 64_000,
              maxOutputTokens: 1024,
              reasoningEffort: { supportedLevels: ['high'], defaultLevel: 'high' },
            },
          ],
        })
      );
      runtime = await createProductUiRuntime({ cwd: root });
      const llm = runtime.llm!;
      llm.resilience = new ProviderResilienceCoordinator({ maxTotalAttempts: 2 });
      expect(llm.getContextWindow()).toBe(32_768);
      const prompt = [{ role: 'user' as const, content: 'reply once' }];
      await expect(llm.chat(prompt)).resolves.toMatchObject({ content: 'fallback reply' });

      const switched = await findCommand('model')!.execute(
        {
          cwd: root,
          config: runtime.config,
          store: runtime.store,
          llm,
          getSession: runtime.getSession,
          ensureSession: runtime.ensureSession,
          sessionComposerControls: runtime.sessionComposerControls,
        },
        'two'
      );
      expect(switched).toMatchObject({ success: true });
      expect(llm.getContextWindow()).toBe(65_536);
      await expect(llm.chatStream(prompt)).resolves.toMatchObject({ content: 'fallback reply' });
      expect(primary.calls).toMatchObject([
        {
          model: 'same-wire-name',
          max_tokens: 512,
          reasoning_effort: 'low',
          authorization: 'Bearer fixture-primary',
        },
        {
          model: 'another-wire-name',
          max_tokens: 768,
          reasoning_effort: 'medium',
          authorization: 'Bearer fixture-primary',
        },
      ]);
      expect(fallback.calls).toMatchObject([
        {
          model: 'same-wire-name',
          max_tokens: 1024,
          reasoning_effort: 'high',
          authorization: 'Bearer fixture-fallback',
        },
        {
          model: 'same-wire-name',
          max_tokens: 1024,
          reasoning_effort: 'high',
          authorization: 'Bearer fixture-fallback',
        },
      ]);
      expect(llm.getLastRequestDiagnostics()).toMatchObject({
        fallbackFromProvider: 'primary',
        fallbackToProvider: 'fallback',
        finalProvider: 'fallback',
      });
    } finally {
      await runtime?.shutdown();
      await Promise.all([primary.close(), fallback.close()]);
      if (previousConfigRoot === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
      else process.env.ORION_CODE_CONFIG_DIR = previousConfigRoot;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

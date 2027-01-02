/**
 * LLMService 单元测试
 *
 * 测试 LLMService 的核心功能，包括：
 * - chatStream usage 提取
 * - 消息格式转换
 * - 工具调用处理
 */

import { getEventListeners, once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  LLMProviderError,
  LLMService,
  ProviderRequestPreflightError,
  normalizeFinishReason,
  type CacheControlContentPart,
  type Message,
  type Tool,
} from '../src/services/llm';
import { ProviderResilienceCoordinator } from '../src/services/provider-resilience';
import { diagnoseProviderError } from '../src/services/provider-diagnostics';

// Skip real API tests if no API key is available
const hasApiKey = Boolean(process.env.ORION_CODE_API_KEY);

function streamEvent(response: ServerResponse, event: object): void {
  response.write('data: ' + JSON.stringify(event) + '\n\n');
}

describe('LLMService', () => {
  describe('toOpenAIMessages (internal)', () => {
    test('converts simple messages', () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });

      // Access internal method via any
      const messages: Message[] = [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi!' },
      ];

      // The method is private, but we can test it via chat call structure
      // For now, just verify the service is constructed correctly
      expect(llm.getModel()).toBe('gpt-4o');
    });

    test('converts tool messages', () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });

      // Tool message format
      const messages: Message[] = [
        { role: 'user', content: 'What is the weather?' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-123',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"location":"Beijing"}' },
            },
          ],
        },
        { role: 'tool', content: '{"temp":25}', tool_call_id: 'call-123' },
      ];

      // Verify service handles tool messages
      expect(llm).toBeDefined();
    });

    test('rejects an incomplete tool-call group before provider serialization', () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'gpt-4o' });
      const serialize = (
        llm as unknown as { toOpenAIMessages: (messages: Message[]) => unknown }
      ).toOpenAIMessages.bind(llm);

      expect(() =>
        serialize([
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'missing-result',
                type: 'function',
                function: { name: 'read_file', arguments: '{}' },
              },
            ],
          },
        ])
      ).toThrow('Incomplete tool-call group');
    });
  });

  describe('setModel/getModel', () => {
    test('setModel changes the model', () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });

      expect(llm.getModel()).toBe('gpt-4o');

      llm.setModel('claude-sonnet-4-6');
      expect(llm.getModel()).toBe('claude-sonnet-4-6');
    });
  });

  describe('getConfigSummary', () => {
    test('returns config summary', () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });

      const summary = llm.getConfigSummary();

      expect(summary.model).toBe('gpt-4o');
      expect(summary.maxTokens).toBe('8192');
      expect(summary.temperature).toBe('0.1');
    });
  });

  describe('provider diagnostics', () => {
    test('classifies common provider failures into structured types', () => {
      const cases = [
        [
          Object.assign(new Error('404 model_not_found: model x does not exist'), {
            status: 404,
            code: 'model_not_found',
          }),
          'model_not_found',
          false,
        ],
        [Object.assign(new Error('401 invalid_api_key'), { status: 401 }), 'auth_failed', false],
        [
          new Error('Xunfei code: 11210, msg: NotEnoughCvError'),
          'quota_or_credit_exhausted',
          false,
        ],
        [
          { status: 403, code: '11210', message: 'NotEnoughCvError' },
          'quota_or_credit_exhausted',
          false,
        ],
        [Object.assign(new Error('429 API_LIMIT'), { status: 429 }), 'rate_limit', true],
        [new Error('code: 10012, msg: EngineInternalError: system is busy'), 'provider_busy', true],
        [new Error('Invalid URL: ht!tp://bad-endpoint'), 'invalid_endpoint', false],
        [
          Object.assign(new Error('Invalid reasoning_effort: level is unsupported'), {
            status: 400,
          }),
          'unsupported_effort',
          false,
        ],
        [new Error('Connection error.'), 'unknown_provider_error', true],
      ] as const;

      for (const [error, type, retryable] of cases) {
        expect(diagnoseProviderError(error)).toMatchObject({ type, retryable });
      }
    });

    test('wraps chat errors with readable diagnostics without leaking keys', async () => {
      const llm = new LLMService({
        apiKey: 'sk-secret123456789',
        model: 'gpt-4o',
      });
      const create = jest.fn().mockRejectedValue(
        Object.assign(new Error('401 invalid_api_key: Bearer sk-secret123456789 rejected'), {
          status: 401,
          code: 'invalid_api_key',
        })
      );

      (llm as any).client = {
        chat: {
          completions: { create },
        },
      };

      let caught: unknown;
      try {
        await llm.chat([{ role: 'user', content: 'Hi' }]);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(LLMProviderError);
      expect(caught).toMatchObject({
        diagnostic: {
          type: 'auth_failed',
          status: 401,
          retryable: false,
        },
      });
      expect((caught as Error).message).toContain('LLM provider error [auth');
      expect((caught as Error).message).not.toContain('sk-secret123456789');
      expect((caught as LLMProviderError).diagnostic.providerMessage).not.toContain(
        'sk-secret123456789'
      );
    });
  });

  describe('non-standard provider responses', () => {
    test.each([
      ['end_turn', 'stop'],
      ['max_tokens', 'length'],
      ['tool_use', 'tool_calls'],
      ['function_call', 'tool_calls'],
      ['safety', 'content_filter'],
      ['error', 'incomplete'],
      ['provider_custom_reason', 'unknown'],
    ] as const)('normalizes provider finish reason %s to %s', (raw, normalized) => {
      expect(normalizeFinishReason(raw)).toBe(normalized);
    });

    test('passes through and normalizes non-stream finish_reason', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'configured-model' });
      (llm as any).client = {
        chat: {
          completions: {
            create: jest.fn().mockResolvedValue({
              id: 'finish-reason-1',
              choices: [{ message: { content: 'partial' }, finish_reason: 'max_tokens' }],
            }),
          },
        },
      };

      const response = await llm.chat([{ role: 'user', content: 'Hi' }]);

      expect(response).toMatchObject({
        content: 'partial',
        finishReason: 'length',
        rawFinishReason: 'max_tokens',
      });
    });

    test.each([
      { responseEndTurn: true, choiceEndTurn: false, expected: false },
      { responseEndTurn: true, choiceEndTurn: null, expected: true },
      { responseEndTurn: 'false', expected: undefined },
      { expected: undefined },
    ])(
      'reads only a structured non-stream end_turn from $responseEndTurn and $choiceEndTurn',
      async ({ responseEndTurn, choiceEndTurn, expected }) => {
        const llm = new LLMService({ apiKey: 'test-key', model: 'configured-model' });
        (llm as any).client = {
          chat: {
            completions: {
              create: jest.fn().mockResolvedValue({
                end_turn: responseEndTurn,
                choices: [
                  {
                    message: { content: 'visible' },
                    finish_reason: 'end_turn',
                    end_turn: choiceEndTurn,
                  },
                ],
              }),
            },
          },
        };

        const response = await llm.chat([{ role: 'user', content: 'Hi' }]);

        expect(response.finishReason).toBe('stop');
        expect(response.rawFinishReason).toBe('end_turn');
        expect(response.endTurn).toBe(expected);
      }
    );

    test.each(['legacy', 'resilience'] as const)(
      'preserves explicit end_turn:false through a usage-only chunk in the %s stream',
      async route => {
        const llm = new LLMService({ apiKey: 'test-key', model: 'configured-model' });
        if (route === 'resilience') llm.resilience = new ProviderResilienceCoordinator({});
        const create = jest.fn(async function* () {
          yield { choices: [{ delta: { content: 'partial answer' } }] };
          yield { choices: [{ delta: {}, finish_reason: 'stop', end_turn: false }] };
          yield { choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } };
        });
        (llm as any).client = { chat: { completions: { create } } };

        const response = await llm.chatStream([{ role: 'user', content: 'Hi' }]);

        expect(response).toMatchObject({
          content: 'partial answer',
          finishReason: 'stop',
          endTurn: false,
          usage: { promptTokens: 2, completionTokens: 1 },
        });
      }
    );

    test('falls back to the configured model when the response omits one', async () => {
      // LLMResponse.model is declared `string`, but `model` is optional on the
      // wire and some OpenAI-compatible gateways leave it out. Without a
      // fallback the field silently becomes `undefined` while still typed as
      // a string, which then shows up in usage accounting and the status line.
      const llm = new LLMService({ apiKey: 'test-key', model: 'configured-model' });
      (llm as any).client = {
        chat: {
          completions: {
            create: jest.fn().mockResolvedValue({
              id: 'no-model-1',
              choices: [{ message: { content: 'ok' } }],
            }),
          },
        },
      };

      const response = await llm.chat([{ role: 'user', content: 'Hi' }]);

      expect(response.model).toBe('configured-model');
      expect(response.content).toBe('ok');
    });

    test('prefers the model the provider actually routed to', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'configured-model' });
      (llm as any).client = {
        chat: {
          completions: {
            create: jest.fn().mockResolvedValue({
              id: 'routed-1',
              model: 'actually-served-model',
              choices: [{ message: { content: 'ok' } }],
            }),
          },
        },
      };

      const response = await llm.chat([{ role: 'user', content: 'Hi' }]);

      expect(response.model).toBe('actually-served-model');
    });
  });

  describe('usage accounting', () => {
    test('extracts provider cost and cached tokens from non-stream responses', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'routed-model' });
      (llm as any).client = {
        chat: {
          completions: {
            create: jest.fn().mockResolvedValue({
              id: 'request-cost-1',
              model: 'routed-model',
              choices: [{ message: { content: 'ok' } }],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 20,
                prompt_tokens_details: { cached_tokens: 60 },
                cost: '0.0042',
              },
            }),
          },
        },
      };
      const observed: any[] = [];
      llm.subscribeUsage(event => observed.push(event));

      const response = await llm.chat([{ role: 'user', content: 'Hi' }]);

      expect(response.usage).toMatchObject({
        promptTokens: 100,
        completionTokens: 20,
        cachedPromptTokens: 60,
        costUsd: 0.0042,
        requestId: 'request-cost-1',
      });
      expect(observed).toHaveLength(1);
      expect(observed[0]).toMatchObject({ model: 'routed-model', operation: 'chat' });
    });

    test('publishes provider cost from the final stream usage chunk', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'routed-model' });
      async function* stream() {
        yield {
          id: 'request-cost-2',
          model: 'routed-model',
          choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
        };
        yield {
          id: 'request-cost-2',
          model: 'routed-model',
          choices: [],
          usage: { prompt_tokens: 50, completion_tokens: 10, total_cost: 0.0021 },
        };
      }
      (llm as any).client = {
        chat: { completions: { create: jest.fn().mockResolvedValue(stream()) } },
      };
      const observed: any[] = [];
      llm.subscribeUsage(event => observed.push(event));

      const response = await llm.chatStream([{ role: 'user', content: 'Hi' }]);

      expect(response.usage).toMatchObject({ costUsd: 0.0021, requestId: 'request-cost-2' });
      expect(observed).toHaveLength(1);
      expect(observed[0]).toMatchObject({ operation: 'chat_stream' });
    });
  });

  describe('chatStream cancellation', () => {
    test('detaches the SDK cancellation bridge after consuming the response', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });
      const controller = new AbortController();
      const create = jest.fn(async function* (
        _params: unknown,
        { signal }: { signal: AbortSignal }
      ) {
        signal.addEventListener('abort', () => undefined, { once: true });
        yield {
          choices: [{ delta: { content: 'ok' } }],
          model: 'gpt-4o',
        };
        yield {
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1 },
          model: 'gpt-4o',
        };
      });

      (llm as any).client = {
        chat: {
          completions: { create },
        },
      };

      const response = await llm.chatStream(
        [{ role: 'user', content: 'Hi' }],
        undefined,
        undefined,
        { abortSignal: controller.signal }
      );

      expect(response.content).toBe('ok');
      expect(create.mock.calls[0][1].signal).not.toBe(controller.signal);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    test('stops processing stream chunks after abort', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });
      const controller = new AbortController();
      const create = jest.fn(async function* () {
        controller.abort();
        yield {
          choices: [{ delta: { content: 'should not render' } }],
          model: 'gpt-4o',
        };
      });
      const onChunk = jest.fn();

      (llm as any).client = {
        chat: {
          completions: { create },
        },
      };

      await expect(
        llm.chatStream([{ role: 'user', content: 'Hi' }], { onChunk }, undefined, {
          abortSignal: controller.signal,
        })
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(onChunk).not.toHaveBeenCalled();
    });
  });

  describe('chatStream final message snapshot', () => {
    test.each([
      {
        scenario: 'a snapshot without any prior delta',
        prefix: '',
        delta: undefined,
        snapshot: '完整回复',
        chunks: ['完整回复'],
      },
      {
        scenario: 'a snapshot extending the streamed prefix',
        prefix: '完整',
        delta: undefined,
        snapshot: '完整回复',
        chunks: ['完整', '回复'],
      },
      {
        scenario: 'a delta alongside its snapshot',
        prefix: '完整',
        delta: '回',
        snapshot: '完整回复',
        chunks: ['完整', '回复'],
      },
      {
        scenario: 'a snapshot that repeats the streamed text',
        prefix: '完整回复',
        delta: undefined,
        snapshot: '完整回复',
        chunks: ['完整回复'],
      },
      {
        scenario: 'a snapshot that disagrees with text already shown',
        prefix: 'original text',
        delta: undefined,
        snapshot: 'replacement text',
        chunks: ['original text'],
        finishReason: 'incomplete',
      },
    ])(
      'preserves append-only text for $scenario',
      async ({ prefix, delta, snapshot, chunks, finishReason = 'stop' }) => {
        const llm = new LLMService({ apiKey: 'test-key', model: 'gpt-4o' });
        const create = jest.fn(async function* () {
          yield { choices: [{ delta: { content: prefix } }] };
          yield {
            choices: [
              {
                delta: { content: delta },
                message: { content: snapshot },
                finish_reason: 'stop',
              },
            ],
          };
        });
        (llm as any).client = { chat: { completions: { create } } };
        const onChunk = jest.fn();

        const result = await llm.chatStream([{ role: 'user', content: 'Reply' }], onChunk);

        expect(result).toMatchObject({ content: chunks.join(''), finishReason });
        expect(onChunk.mock.calls.map(([text]) => text)).toEqual(chunks);
        if (finishReason === 'incomplete') expect(create.mock.calls.length).toBeGreaterThan(1);
        else expect(create).toHaveBeenCalledTimes(1);
      }
    );
  });

  describe('chatStream tool calls', () => {
    test('parses multiple tool calls from a single streaming delta chunk', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });
      const create = jest.fn(async function* () {
        yield {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call-0',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
                  },
                  {
                    index: 1,
                    id: 'call-1',
                    type: 'function',
                    function: { name: 'grep', arguments: '{"pattern":"foo"}' },
                  },
                ],
              },
              finish_reason: 'tool_use',
            },
          ],
          model: 'gpt-4o',
        };
      });

      (llm as any).client = {
        chat: {
          completions: { create },
        },
      };

      const response = await llm.chatStream([{ role: 'user', content: 'Inspect' }]);

      expect(response.toolCalls).toHaveLength(2);
      expect(response.toolCalls?.map(call => call.function.name)).toEqual(['read_file', 'grep']);
      expect(response.toolCalls?.map(call => JSON.parse(call.function.arguments))).toEqual([
        { path: 'a.ts' },
        { pattern: 'foo' },
      ]);
      expect(response.finishReason).toBe('tool_calls');
      expect(response.rawFinishReason).toBe('tool_use');
    });

    test('replaces tool arguments when the final frame contains a complete message snapshot', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'gpt-4o' });
      const create = jest.fn(async function* () {
        yield {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call-0',
                    function: { name: 'read_file', arguments: '{"path":' },
                  },
                ],
              },
            },
          ],
        };
        yield {
          choices: [
            {
              message: {
                tool_calls: [
                  { id: 'call-0', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
                  { id: 'call-1', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        };
      });
      (llm as any).client = { chat: { completions: { create } } };

      const result = await llm.chatStream([{ role: 'user', content: 'Read both files' }]);

      expect(result.finishReason).toBe('tool_calls');
      expect(result.toolCalls?.map(call => [call.id, call.function.arguments])).toEqual([
        ['call-0', '{"path":"a.ts"}'],
        ['call-1', '{"path":"b.ts"}'],
      ]);
    });
  });

  describe.each(['legacy', 'resilience'] as const)('%s stream termination', route => {
    function createService(maxAttempts = 1): LLMService {
      const llm = new LLMService({ apiKey: 'test-key', model: 'gpt-4o' });
      if (route === 'resilience') {
        llm.resilience = new ProviderResilienceCoordinator({
          maxTotalAttempts: maxAttempts,
          baseDelayMs: 0,
          maxDelayMs: 0,
        });
      } else {
        (llm as any).config.maxRetries = maxAttempts - 1;
        (llm as any).config.retryBaseDelay = 0;
      }
      return llm;
    }

    test.each([
      ['{"path":"a.ts"}', null],
      ['{"path":', 'tool_calls'],
      ['not-json', 'tool_calls'],
    ])('rejects calls with arguments %s and finish %s', async (args, finishReason) => {
      const llm = createService();
      const create = jest.fn(async function* () {
        yield {
          choices: [
            {
              delta: {
                content: 'Visible before EOF',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call-0',
                    type: 'function',
                    function: { name: 'read_file', arguments: args },
                  },
                ],
              },
              finish_reason: finishReason,
            },
          ],
        };
        yield { choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } };
      });
      (llm as any).client = { chat: { completions: { create } } };
      const onChunk = jest.fn();

      const result = await llm.chatStream([{ role: 'user', content: 'Inspect' }], onChunk);

      expect(result).toMatchObject({
        content: 'Visible before EOF',
        finishReason: 'incomplete',
        usage: { promptTokens: 2, completionTokens: 1 },
      });
      expect(result.toolCalls).toBeUndefined();
      expect(onChunk.mock.calls).toEqual([['Visible before EOF']]);
      expect(create).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['call-0', 'call-0'],
      ['call-0', ''],
    ])('rejects a tool batch with call IDs %j and %j before dispatch', async (firstId, lastId) => {
      const llm = createService();
      const create = jest.fn(async function* () {
        yield {
          choices: [
            {
              delta: {
                content: 'Visible before the invalid calls',
                tool_calls: [firstId, lastId].map((id, index) => ({
                  id,
                  index,
                  type: 'function',
                  function: {
                    name: 'read_file',
                    arguments: JSON.stringify({ path: `file-${index}` }),
                  },
                })),
              },
              finish_reason: 'tool_calls',
            },
          ],
        };
      });
      (llm as any).client = { chat: { completions: { create } } };
      const onChunk = jest.fn();

      const result = await llm.chatStream([{ role: 'user', content: 'Inspect' }], onChunk);

      expect(result).toMatchObject({
        content: 'Visible before the invalid calls',
        finishReason: 'incomplete',
      });
      expect(result.toolCalls).toBeUndefined();
      expect(onChunk.mock.calls).toEqual([['Visible before the invalid calls']]);
      expect(create).toHaveBeenCalledTimes(1);
    });

    test.each([
      { name: 'changed ID', firstId: 'first', lastId: 'second', resultId: undefined },
      { name: 'repeated ID', firstId: 'first', lastId: 'first', resultId: 'first' },
      { name: 'late ID', firstId: undefined, lastId: 'first', resultId: 'first' },
      { name: 'omitted ID', firstId: 'first', lastId: undefined, resultId: 'first' },
      { name: 'absent ID', firstId: undefined, lastId: undefined, resultId: 'call_0' },
    ])(
      'preserves call identity across fragments with $name',
      async ({ firstId, lastId, resultId }) => {
        const llm = createService();
        const create = jest.fn(async function* () {
          yield {
            choices: [
              {
                delta: {
                  content: 'Visible before the tool call',
                  tool_calls: [
                    {
                      index: 0,
                      id: firstId,
                      function: { name: 'read_file', arguments: '{"path":' },
                    },
                  ],
                },
              },
            ],
          };
          yield {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: lastId, function: { arguments: '"a.ts"}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          };
        });
        (llm as any).client = { chat: { completions: { create } } };

        const result = await llm.chatStream([{ role: 'user', content: 'Inspect' }]);

        expect(result.content).toBe('Visible before the tool call');
        expect(result.finishReason).toBe(resultId ? 'tool_calls' : 'incomplete');
        expect(result.toolCalls).toEqual(
          resultId
            ? [
                {
                  id: resultId,
                  type: 'function',
                  function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
                },
              ]
            : undefined
        );
        expect(create).toHaveBeenCalledTimes(1);
      }
    );

    test('retries a usage-only EOF and keeps only the completed attempt', async () => {
      const llm = createService(2);
      const create = jest
        .fn()
        .mockImplementationOnce(async function* () {
          yield { choices: [], usage: { prompt_tokens: 2, completion_tokens: 0 } };
        })
        .mockImplementationOnce(async function* () {
          yield {
            choices: [{ delta: { content: 'Recovered' }, finish_reason: 'end_turn' }],
          };
        });
      (llm as any).client = { chat: { completions: { create } } };
      const onChunk = jest.fn();

      await expect(
        llm.chatStream([{ role: 'user', content: 'Hello' }], onChunk)
      ).resolves.toMatchObject({
        content: 'Recovered',
        finishReason: 'stop',
      });
      expect(onChunk.mock.calls).toEqual([['Recovered']]);
      expect(create).toHaveBeenCalledTimes(2);
    });

    test('keeps visible text when the recovery request fails before streaming', async () => {
      const llm = createService(2);
      const create = jest
        .fn()
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Visible before EOF' } }] };
        })
        .mockRejectedValueOnce(Object.assign(new Error('Invalid credential'), { status: 401 }));
      (llm as any).client = { chat: { completions: { create } } };
      const onChunk = jest.fn();

      await expect(
        llm.chatStream([{ role: 'user', content: 'Hello' }], onChunk)
      ).resolves.toMatchObject({
        content: 'Visible before EOF',
        finishReason: 'incomplete',
      });
      expect(onChunk.mock.calls).toEqual([['Visible before EOF']]);
      expect(create).toHaveBeenCalledTimes(2);
    });
  });

  describe('provider response deadlines', () => {
    function streamText(response: ServerResponse, content: string, last = false): void {
      const event = {
        choices: [{ index: 0, delta: { content }, finish_reason: last ? 'stop' : null }],
      };
      response.write('data: ' + JSON.stringify(event) + '\n\n');
      if (last) response.end('data: [DONE]\n\n');
    }

    test.each(['coordinated', 'direct'] as const)(
      'bounds a stalled HTTP 200 JSON body for a %s completion',
      async mode => {
        let requests = 0;
        let disconnected!: () => void;
        const firstClosed = new Promise<void>(resolve => {
          disconnected = resolve;
        });
        await withProvider(
          response => {
            response.writeHead(200, { 'content-type': 'application/json' });
            if (++requests === 1) {
              response.once('close', disconnected);
              response.write('{"choices":');
              return;
            }
            response.end(
              JSON.stringify({
                choices: [{ message: { content: 'Recovered.' }, finish_reason: 'stop' }],
              })
            );
          },
          async llm => {
            if (mode === 'direct') llm.resilience = undefined;
            const guard = AbortSignal.timeout(1500);
            const operation = llm.chat(
              [{ role: 'user', content: 'Review the sample changes.' }],
              undefined,
              { abortSignal: guard }
            );
            if (mode === 'direct') {
              await expect(operation).rejects.toBeInstanceOf(LLMProviderError);
              expect(requests).toBe(1);
            } else {
              await expect(operation).resolves.toMatchObject({ content: 'Recovered.' });
              expect(requests).toBe(2);
            }
            await firstClosed;
            expect(guard.aborted).toBe(false);
          },
          false
        );
      }
    );

    test('keeps the HTTP 401 status when a non-streaming error body stalls', async () => {
      let requests = 0;
      await withProvider(
        response => {
          requests++;
          response.writeHead(401, { 'content-type': 'application/json' });
          response.write('{"error":');
        },
        async llm => {
          const guard = AbortSignal.timeout(1500);
          await expect(
            llm.chat([{ role: 'user', content: 'Review the sample changes.' }], undefined, {
              abortSignal: guard,
            })
          ).rejects.toMatchObject({
            originalError: { status: 401 },
            diagnostics: { attempts: [expect.objectContaining({ failureKind: 'auth_failed' })] },
          });
          expect(guard.aborted).toBe(false);
          expect(requests).toBe(1);
        },
        false
      );
    });

    test('does not turn caller cancellation of a JSON body into a retry', async () => {
      const caller = new AbortController();
      let requests = 0;
      await withProvider(
        response => {
          requests++;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.write('{"choices":');
          const timer = setTimeout(() => caller.abort(), 35);
          response.once('close', () => clearTimeout(timer));
        },
        async llm => {
          await expect(
            llm.chat([{ role: 'user', content: 'Review the sample changes.' }], undefined, {
              abortSignal: caller.signal,
            })
          ).rejects.toThrow('aborted by signal');
          expect(requests).toBe(1);
        },
        false
      );
    });

    async function withProvider(
      reply: (response: ServerResponse) => void,
      run: (llm: LLMService) => Promise<void>,
      openSse = true
    ): Promise<void> {
      const server = createServer((request, response) => {
        request.resume();
        request.once('end', () => {
          if (openSse) {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.flushHeaders();
          }
          reply(response);
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const service = new LLMService({
          apiKey: 'test-key',
          model: 'fixture',
          timeout: 300,
          baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        });
        service.resilience = new ProviderResilienceCoordinator({
          maxTotalAttempts: 2,
          baseDelayMs: 0,
          maxDelayMs: 0,
        });
        await run(service);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }

    test.each([401, 503])(
      'bounds stream setup after a stalled HTTP %i error body',
      async status => {
        let requests = 0;
        let disconnected!: () => void;
        const firstClosed = new Promise<void>(resolve => {
          disconnected = resolve;
        });
        await withProvider(
          response => {
            if (++requests === 1) {
              response.once('close', disconnected);
              response.writeHead(status, { 'content-type': 'application/json' });
              response.write('{"error":');
              return;
            }
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            streamText(response, 'Recovered.', true);
          },
          async llm => {
            const run = llm.chatStream(
              [{ role: 'user', content: 'Test an error response that does not end.' }],
              undefined,
              undefined,
              { abortSignal: AbortSignal.timeout(1500) }
            );
            if (status === 401) {
              await expect(run).rejects.toMatchObject({
                diagnostic: { status: 401, type: 'auth_failed', retryable: false },
              });
              expect(requests).toBe(1);
            } else {
              await expect(run).resolves.toMatchObject({ content: 'Recovered.' });
              expect(requests).toBe(2);
              expect(llm.getLastRequestDiagnostics()).toMatchObject({ lastRetryStatus: 503 });
            }
            await firstClosed;
          },
          false
        );
      }
    );

    test('retries when stream setup times out before response headers', async () => {
      let requests = 0;
      await withProvider(
        response => {
          if (++requests === 1) return;
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          streamText(response, 'Recovered before stream.', true);
        },
        async llm => {
          await expect(
            llm.chatStream([{ role: 'user', content: 'Test response headers timeout.' }])
          ).resolves.toMatchObject({ content: 'Recovered before stream.' });
          expect(requests).toBe(2);
        },
        false
      );
    });

    test('cancels a stalled error body without retrying the caller cancellation', async () => {
      const caller = new AbortController();
      let requests = 0;
      await withProvider(
        response => {
          requests++;
          response.writeHead(503, { 'content-type': 'application/json' });
          response.write('{"error":');
          const timer = setTimeout(() => caller.abort(), 35);
          response.once('close', () => clearTimeout(timer));
        },
        async llm => {
          await expect(
            llm.chatStream(
              [{ role: 'user', content: 'Test caller cancellation.' }],
              undefined,
              undefined,
              {
                abortSignal: caller.signal,
              }
            )
          ).rejects.toMatchObject({ name: 'AbortError' });
          expect(requests).toBe(1);
        },
        false
      );
    });

    test('keeps a healthy stream open beyond the setup timeout', async () => {
      let requests = 0;
      await withProvider(
        response => {
          requests++;
          let chunk = 0;
          streamText(response, 'a');
          const timer = setInterval(() => {
            const last = ++chunk === 6;
            streamText(response, 'a', last);
            if (last) clearInterval(timer);
          }, 80);
          response.once('close', () => clearInterval(timer));
        },
        async llm => {
          await expect(
            llm.chatStream([{ role: 'user', content: 'Test regular SSE traffic.' }])
          ).resolves.toMatchObject({ content: 'aaaaaaa', finishReason: 'stop' });
          expect(requests).toBe(1);
        }
      );
    });

    test.each(['', 'Partial'] as const)('ignores SSE keepalives after %j', async partial => {
      let requests = 0;
      let firstConnectionClosed = false;
      await withProvider(
        response => {
          if (++requests === 1) {
            if (partial) streamText(response, partial);
            const timer = setInterval(() => {
              streamEvent(response, { type: 'ping' });
              streamEvent(response, { id: 'same-id', model: 'fixture', choices: [] });
              streamEvent(response, { choices: [{ delta: { role: 'assistant', content: '' } }] });
            }, 30);
            response.once('close', () => {
              clearInterval(timer);
              firstConnectionClosed = true;
            });
            return;
          }
          streamText(response, partial + ' Recovered.', true);
        },
        async llm => {
          const received: string[] = [];
          await expect(
            llm.chatStream(
              [{ role: 'user', content: 'Test metadata during a stalled stream.' }],
              chunk => received.push(chunk),
              undefined,
              { abortSignal: AbortSignal.timeout(1800) }
            )
          ).resolves.toMatchObject({ content: partial + ' Recovered.', finishReason: 'stop' });
          expect(received.join('')).toBe(partial + ' Recovered.');
          expect(requests).toBe(2);
          expect(firstConnectionClosed).toBe(true);
        }
      );
    });

    test('counts reasoning and tool fragments as progress with no visible text', async () => {
      let requests = 0;
      const reasoning = jest.fn();
      await withProvider(
        response => {
          requests++;
          const frames = [
            { delta: { reasoning_content: 'first' } },
            { delta: { reasoning_content: 'next' } },
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_read', function: { name: 'read_file', arguments: '{' } },
                ],
              },
            },
            {
              delta: { tool_calls: [{ index: 0, function: { arguments: '"file":"sample.txt"' } }] },
            },
            { delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] } },
            { finish_reason: 'tool_calls' },
          ];
          let index = 0;
          const timer = setInterval(() => {
            streamEvent(response, { choices: [frames[index++]] });
            if (index === frames.length) {
              clearInterval(timer);
              response.end('data: [DONE]\n\n');
            }
          }, 100);
          response.once('close', () => clearInterval(timer));
        },
        async llm => {
          await expect(
            llm.chatStream([{ role: 'user', content: 'Test long tool streams.' }], {
              onThinkingText: reasoning,
            })
          ).resolves.toMatchObject({
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'call_read',
                function: { name: 'read_file', arguments: '{"file":"sample.txt"}' },
              },
            ],
          });
          expect(reasoning.mock.calls).toEqual([['first'], ['next']]);
          expect(requests).toBe(1);
        }
      );
    });

    test.each(['', 'Partial'] as const)('recovers a stalled stream after %j', async partial => {
      let requests = 0;
      let firstConnectionClosed = false;
      await withProvider(
        response => {
          if (++requests === 1) {
            response.once('close', () => {
              firstConnectionClosed = true;
            });
            if (partial) streamText(response, partial);
            return;
          }
          streamText(response, partial + ' Result.', true);
        },
        async llm => {
          const received: string[] = [];
          const result = await llm.chatStream(
            [{ role: 'user', content: 'Test idle recovery.' }],
            chunk => received.push(chunk),
            undefined,
            { abortSignal: AbortSignal.timeout(2200) }
          );
          expect(result).toMatchObject({ finishReason: 'stop', content: partial + ' Result.' });
          expect(received.join('')).toBe(partial + ' Result.');
          expect(requests).toBe(2);
          expect(firstConnectionClosed).toBe(true);
        }
      );
    });

    test('diagnoses an idle stream after the retry budget is exhausted', async () => {
      let requests = 0;
      await withProvider(
        () => {
          requests++;
        },
        async llm => {
          await expect(
            llm.chatStream(
              [{ role: 'user', content: 'Test exhausted idle retries.' }],
              undefined,
              undefined,
              { abortSignal: AbortSignal.timeout(2200) }
            )
          ).rejects.toMatchObject({
            diagnostic: {
              type: 'stream_idle_timeout',
              retryable: true,
              hint: expect.stringContaining('Retry or select another provider.'),
            },
          });
          expect(requests).toBe(2);
        }
      );
    });

    test('retains visible text when idle recovery also stalls', async () => {
      let requests = 0;
      await withProvider(
        response => {
          requests++;
          streamText(response, 'Partial');
        },
        async llm => {
          const received: string[] = [];
          const result = await llm.chatStream(
            [{ role: 'user', content: 'Test exhausted idle recovery.' }],
            chunk => received.push(chunk),
            undefined,
            { abortSignal: AbortSignal.timeout(2200) }
          );
          expect(result).toMatchObject({ finishReason: 'incomplete', content: 'Partial' });
          expect(received.join('')).toBe('Partial');
          expect(requests).toBe(2);
        }
      );
    });

    test('restarts the idle deadline as events arrive', async () => {
      let requests = 0;
      await withProvider(
        response => {
          requests++;
          let remaining = 7;
          const interval = setInterval(() => streamText(response, 'x', --remaining === 0), 70);
          response.once('close', () => clearInterval(interval));
        },
        async llm => {
          const result = await llm.chatStream(
            [{ role: 'user', content: 'Continue streaming.' }],
            undefined,
            undefined,
            { abortSignal: AbortSignal.timeout(2200) }
          );
          expect(result).toMatchObject({ finishReason: 'stop', content: 'xxxxxxx' });
          expect(requests).toBe(1);
        }
      );
    });

    test('retains user cancellation without admitting an idle retry', async () => {
      const controller = new AbortController();
      let requests = 0;
      await withProvider(
        response => {
          requests++;
          streamText(response, 'Partial');
        },
        async llm => {
          await expect(
            llm.chatStream(
              [{ role: 'user', content: 'Cancel the conversation.' }],
              () => controller.abort(),
              undefined,
              { abortSignal: controller.signal }
            )
          ).rejects.toMatchObject({ name: 'AbortError' });
          expect(requests).toBe(1);
        }
      );
    });
  });

  describe('provider transient errors', () => {
    test.each(['socket reset', 'missing terminal'])(
      'recovers a committed stream after %s without replaying visible text',
      async interruption => {
        const llm = new LLMService({ apiKey: 'test-key', model: 'gpt-4o' });
        llm.resilience = new ProviderResilienceCoordinator({
          maxTotalAttempts: 2,
          baseDelayMs: 0,
          maxDelayMs: 0,
          minRateLimitDelayMs: 0,
        });
        const create = jest
          .fn()
          .mockImplementationOnce(async function* () {
            yield {
              id: 'interrupted-request',
              choices: [{ delta: { content: 'hello world' } }],
              model: 'gpt-4o',
            };
            if (interruption === 'socket reset') throw new Error('socket ECONNRESET after data');
          })
          .mockImplementationOnce(async function* () {
            yield {
              id: 'recovery-request',
              choices: [{ delta: { content: 'hello world recovered' } }],
              model: 'gpt-4o',
            };
            yield {
              id: 'recovery-request',
              choices: [{ delta: {}, finish_reason: 'end_turn' }],
              usage: { prompt_tokens: 5, completion_tokens: 3 },
              model: 'gpt-4o',
            };
          });
        (llm as any).client = { chat: { completions: { create } } };
        const visible: string[] = [];

        const response = await llm.chatStream(
          [{ role: 'user', content: 'Recover safely' }],
          chunk => visible.push(chunk)
        );

        expect(create).toHaveBeenCalledTimes(2);
        expect(visible).toEqual(['hello world', ' recovered']);
        expect(visible.join('')).toBe('hello world recovered');
        expect(response).toMatchObject({
          content: 'hello world recovered',
          finishReason: 'stop',
          rawFinishReason: 'end_turn',
        });
        expect(llm.getLastRequestDiagnostics()).toMatchObject({
          retryCount: 1,
          recoveryCount: 1,
          unknownBilledAttemptCount: 1,
          usageConfidence: 'partial',
        });
      }
    );

    test('surfaces production resilience retry diagnostics for turn accounting', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'gpt-4o' });
      llm.resilience = new ProviderResilienceCoordinator({
        maxTotalAttempts: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
      });
      const create = jest
        .fn()
        .mockRejectedValueOnce(new Error('network error'))
        .mockImplementationOnce(async function* () {
          yield {
            choices: [{ delta: { content: 'recovered' }, finish_reason: 'stop' }],
            model: 'gpt-4o',
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          };
        });
      (llm as any).client = { chat: { completions: { create } } };

      await expect(
        llm.chatStream([{ role: 'user', content: 'Retry safely' }])
      ).resolves.toMatchObject({ content: 'recovered' });

      expect(create).toHaveBeenCalledTimes(2);
      expect(llm.getLastRequestDiagnostics()).toMatchObject({
        retryCount: 1,
        retryDelayMs: 0,
        retryErrorTypes: ['invalid_endpoint'],
        lastRetryErrorType: 'invalid_endpoint',
        finalModel: 'gpt-4o',
        fallbackTriggered: false,
      });
    });

    test('keeps a production resilience preflight rejection typed and fail-fast', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'gpt-4o' });
      llm.resilience = new ProviderResilienceCoordinator({
        maxTotalAttempts: 3,
        baseDelayMs: 0,
        maxDelayMs: 0,
      });
      const create = jest.fn();
      const preflight = jest.fn(() => ({
        available: false,
        reason: 'goal budget exhausted',
      }));
      (llm as any).client = { chat: { completions: { create } } };
      llm.setProviderRequestPreflight(preflight);

      const request = llm.chatStream([{ role: 'user', content: 'Do not send' }]);
      await expect(request).rejects.toBeInstanceOf(ProviderRequestPreflightError);
      await expect(request).rejects.toThrow('goal budget exhausted');

      expect(preflight).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
      expect(llm.getLastRequestDiagnostics()).toMatchObject({
        retryCount: 0,
        fallbackTriggered: false,
      });
    });

    test('reports an unswitched resilience fallback disposition fail-closed', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'primary-model' });
      llm.resilience = {
        execute: jest.fn().mockResolvedValue({
          result: { content: 'ok', model: 'primary-model' },
          diagnostics: {
            logicalRequestId: 'fallback-diagnostic',
            operation: 'root_chat_stream',
            requestedModel: 'primary-model',
            finalModel: 'primary-model',
            finalState: 'succeeded',
            attempts: [],
            retryCount: 0,
            recoveryCount: 0,
            fallbackCount: 1,
            totalBackoffMs: 0,
            sdkRetriesDisabled: true,
            usageConfidence: 'unknown',
            unknownBilledAttemptCount: 1,
          },
        }),
      } as any;

      await expect(
        llm.chatStream([{ role: 'user', content: 'Use fallback' }])
      ).resolves.toMatchObject({ content: 'ok' });

      expect(llm.getLastRequestDiagnostics()).toMatchObject({
        retryCount: 0,
        fallbackTriggered: true,
        fallbackFromModel: 'primary-model',
        finalModel: 'primary-model',
        usingFallback: false,
      });
      expect(llm.getLastRequestDiagnostics().fallbackToModel).toBeUndefined();
    });

    test('runs budget preflight before a non-stream provider call', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'gpt-4o' });
      llm.resilience = new ProviderResilienceCoordinator({
        maxTotalAttempts: 3,
        baseDelayMs: 0,
        maxDelayMs: 0,
      });
      const create = jest.fn();
      (llm as any).client = { chat: { completions: { create } } };
      const preflight = jest.fn(() => ({ available: false, reason: 'goal budget exhausted' }));
      llm.setProviderRequestPreflight(preflight);

      await expect(
        llm.chat([{ role: 'user', content: 'Do not send this request' }])
      ).rejects.toBeInstanceOf(ProviderRequestPreflightError);
      expect(create).not.toHaveBeenCalled();
      expect(preflight).toHaveBeenCalledTimes(1);
      expect(preflight).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'chat',
          attempt: 1,
          model: 'gpt-4o',
          estimatedPromptTokens: expect.any(Number),
        })
      );
    });

    test('runs budget preflight before every stream retry and prevents the denied attempt', async () => {
      const llm = new LLMService({ apiKey: 'test-key', model: 'xopglm51' });
      (llm as any).config.retryBaseDelay = 1;
      (llm as any).config.maxRetries = 2;
      const create = jest
        .fn()
        .mockRejectedValue(new Error('code: 10012, msg: EngineInternalError: system is busy'));
      (llm as any).client = { chat: { completions: { create } } };
      const preflight = jest.fn(({ attempt }: { attempt: number }) => ({
        available: attempt < 2,
        reason: attempt < 2 ? undefined : 'retry would exceed goal budget',
      }));
      llm.setProviderRequestPreflight(preflight);

      await expect(
        llm.chatStream([{ role: 'user', content: 'Retry safely' }])
      ).rejects.toMatchObject({
        name: 'ProviderRequestPreflightError',
        message: 'retry would exceed goal budget',
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(preflight).toHaveBeenCalledTimes(2);
    });

    test('retries Xunfei busy errors and returns the later stream response', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'xopglm51',
      });
      (llm as any).config.retryBaseDelay = 1;
      (llm as any).config.maxRetries = 1;

      const create = jest
        .fn()
        .mockRejectedValueOnce(
          new Error(
            'Xunfei request failed with Sid: abc code: 10012, msg: EngineInternalError:The system is busy, please try again later.'
          )
        )
        .mockImplementationOnce(async function* () {
          yield {
            choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
            model: 'xopglm51',
          };
        });

      (llm as any).client = {
        chat: {
          completions: { create },
        },
      };

      const response = await llm.chatStream([{ role: 'user', content: 'Hi' }]);

      expect(response.content).toBe('ok');
      expect(create).toHaveBeenCalledTimes(2);
    });

    test('retries generic provider rate-limit messages', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'xopglm51',
      });
      (llm as any).config.retryBaseDelay = 1;
      (llm as any).config.maxRetries = 1;

      const create = jest
        .fn()
        .mockRejectedValueOnce(new Error('API_LIMIT'))
        .mockImplementationOnce(async function* () {
          yield {
            choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
            model: 'xopglm51',
          };
        });

      (llm as any).client = {
        chat: {
          completions: { create },
        },
      };

      const response = await llm.chatStream([{ role: 'user', content: 'Hi' }]);

      expect(response.content).toBe('ok');
      expect(create).toHaveBeenCalledTimes(2);
    });

    test('does not retry Xunfei insufficient credit errors', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'xopglm51',
      });
      (llm as any).config.retryBaseDelay = 1;
      (llm as any).config.maxRetries = 3;

      const create = jest
        .fn()
        .mockRejectedValue(
          new Error('Xunfei request failed with Sid: abc code: 11210, msg: NotEnoughCvError')
        );

      (llm as any).client = {
        chat: {
          completions: { create },
        },
      };

      await expect(llm.chatStream([{ role: 'user', content: 'Hi' }])).rejects.toMatchObject({
        diagnostic: {
          type: 'quota_or_credit_exhausted',
          retryable: false,
        },
      });
      expect(create).toHaveBeenCalledTimes(1);
    });

    test('does not retry quota exhaustion errors', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'xopglm51',
      });
      (llm as any).config.retryBaseDelay = 1;
      (llm as any).config.maxRetries = 3;

      const create = jest
        .fn()
        .mockRejectedValue(new Error('429 insufficient_quota: credit exhausted'));

      (llm as any).client = {
        chat: {
          completions: { create },
        },
      };

      await expect(llm.chatStream([{ role: 'user', content: 'Hi' }])).rejects.toMatchObject({
        diagnostic: {
          type: 'quota_or_credit_exhausted',
          retryable: false,
        },
      });
      expect(create).toHaveBeenCalledTimes(1);
    });

    test('abort signal cancels provider retry backoff immediately', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'xopglm51',
      });
      (llm as any).config.retryBaseDelay = 10000;
      (llm as any).config.maxRetries = 2;

      const create = jest
        .fn()
        .mockRejectedValue(
          new Error(
            'Xunfei request failed with Sid: abc code: 10012, msg: EngineInternalError:The system is busy, please try again later.'
          )
        );

      (llm as any).client = {
        chat: {
          completions: { create },
        },
      };

      const controller = new AbortController();
      const response = llm.chatStream([{ role: 'user', content: 'Hi' }], undefined, undefined, {
        abortSignal: controller.signal,
      });

      await new Promise(resolve => setTimeout(resolve, 0));
      expect(create).toHaveBeenCalledTimes(1);

      controller.abort();

      await expect(response).rejects.toThrow('Operation cancelled');
      expect(create).toHaveBeenCalledTimes(1);
    });
  });

  // Real API tests (only run if API key is available)
  describe('Real API (requires ORION_CODE_API_KEY)', () => {
    if (!hasApiKey) {
      test.skip('Skipping real API tests - no ORION_CODE_API_KEY', () => {});
      return;
    }

    test('chatStream returns usage with stream_options', async () => {
      const config = {
        apiKey: process.env.ORION_CODE_API_KEY!,
        baseUrl: process.env.ORION_CODE_API_BASE_URL,
        model: process.env.ORION_CODE_MODEL || 'gpt-4o',
      };

      const llm = new LLMService(config);

      const messages: Message[] = [{ role: 'user', content: 'Say "test" and nothing else.' }];

      const response = await llm.chatStream(messages, {
        onChunk: chunk => {
          // Just consume chunks
        },
      });

      expect(response.content).toBeDefined();
      expect(response.content.length).toBeGreaterThan(0);

      // This is the critical test: usage should be present
      expect(response.usage).toBeDefined();
      expect(response.usage!.promptTokens).toBeGreaterThan(0);
      expect(response.usage!.completionTokens).toBeGreaterThan(0);
    }, 30000);
  });

  describe('Prompt cache control', () => {
    test('cacheControl: ephemeral converts to content array with cache_control block', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });

      (llm as any).client = {
        chat: {
          completions: {
            create: jest.fn(async (params: any) => ({
              choices: [{ message: { content: 'ok', tool_calls: [] } }],
              model: 'gpt-4o',
            })),
          },
        },
      };

      const messages: Message[] = [
        { role: 'system', content: 'You are Orion Code.', cacheControl: { type: 'ephemeral' } },
        { role: 'user', content: 'Hello' },
      ];

      await llm.chat(messages);

      const callArgs = ((llm as any).client.chat.completions.create as jest.Mock).mock.calls[0];
      const capturedMessages = callArgs[0].messages;

      // Static system message should have content array with cache_control
      const sysMsg = capturedMessages[0];
      expect(Array.isArray(sysMsg.content)).toBe(true);
      expect(sysMsg.content[0]).toEqual({ type: 'text', text: 'You are Orion Code.' });
      expect(sysMsg.content[1]).toHaveProperty('cache_control', { type: 'ephemeral' });

      // User message should remain plain string
      expect(capturedMessages[1].content).toBe('Hello');
    });

    test('messages without cacheControl remain plain strings', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });

      (llm as any).client = {
        chat: {
          completions: {
            create: jest.fn(async () => ({
              choices: [{ message: { content: 'ok', tool_calls: [] } }],
              model: 'gpt-4o',
            })),
          },
        },
      };

      await llm.chat([
        { role: 'system', content: 'No cache.' },
        { role: 'user', content: 'Hi' },
      ]);

      const callArgs = ((llm as any).client.chat.completions.create as jest.Mock).mock.calls[0];
      const messages = callArgs[0].messages;

      // No cacheControl → plain string content
      expect(typeof messages[0].content).toBe('string');
      expect(typeof messages[1].content).toBe('string');
    });

    test('cacheControl on assistant/tool messages works correctly', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });

      (llm as any).client = {
        chat: {
          completions: {
            create: jest.fn(async () => ({
              choices: [{ message: { content: 'ok', tool_calls: [] } }],
              model: 'gpt-4o',
            })),
          },
        },
      };

      // Cache control should NOT affect messages with tool_calls (those use their own format)
      await llm.chat([
        { role: 'system', content: 'System.', cacheControl: { type: 'ephemeral' } },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"x.ts"}' },
            },
          ],
        },
        { role: 'tool', content: '{"ok":true}', tool_call_id: 'call-1' },
      ]);

      const callArgs = ((llm as any).client.chat.completions.create as jest.Mock).mock.calls[0];
      const messages = callArgs[0].messages;

      // System: content array with cache_control
      expect(Array.isArray(messages[0].content)).toBe(true);
      // Assistant with tool_calls: object format, not content array
      expect(messages[0].role).toBe('system');
      expect(messages[1].role).toBe('assistant');
      expect(messages[1].tool_calls).toBeDefined();
    });

    test('cache_control content part matches CacheControlContentPart shape', async () => {
      const llm = new LLMService({
        apiKey: 'test-key',
        model: 'gpt-4o',
      });

      (llm as any).client = {
        chat: {
          completions: {
            create: jest.fn(async () => ({
              choices: [{ message: { content: 'ok', tool_calls: [] } }],
              model: 'gpt-4o',
            })),
          },
        },
      };

      await llm.chat([
        { role: 'system', content: 'static prefix', cacheControl: { type: 'ephemeral' } },
      ]);

      const callArgs = ((llm as any).client.chat.completions.create as jest.Mock).mock.calls[0];
      const cachePart = callArgs[0].messages[0].content[1] as CacheControlContentPart;

      // Verify the part matches the CacheControlContentPart interface exactly
      expect(cachePart.type).toBe('text');
      expect(cachePart.text).toBe('');
      expect(cachePart.cache_control.type).toBe('ephemeral');
      // No 'as any' — this is a properly typed object
    });
  });
});

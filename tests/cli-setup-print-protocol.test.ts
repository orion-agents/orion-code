import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ToolResult } from '../src/framework/tool';

jest.setTimeout(40_000);

const root = resolve(__dirname, '..');
const entry = realpathSync(process.env.ORION_CLI_TEST_ENTRY ?? join(root, 'bin', 'orion'));
const register = join(root, 'node_modules', 'ts-node', 'register', 'transpile-only');
const runtimeFlags = entry.endsWith('.ts') ? ['--require', register] : [];
const secret = 'setup-invalid-credential-sentinel';
const validCredential = 'only-a-local-fixture-key';
const partialResetText = 'Partial reply before TCP reset.';
const finishedResetPrefix = 'Final reply ';
const finishedResetSuffix = 'before the response socket reset.';
const finishedResetText = finishedResetPrefix + finishedResetSuffix;
const snapshotReport = '{"verdict":"passed"}';
const conflictingReport = '{"verdict":"failed"}';
const finishedToolResetArguments = JSON.stringify({ path: 'terminal-tool.txt', content: 'saved' });
const finishedToolResetFixtures = new Map([
  ['STREAM_RESET_TOOL_BATCH', { id: 'terminal-write', args: finishedToolResetArguments }],
  ['STREAM_RESET_TOOL_BATCH_NO_ID', { id: undefined, args: finishedToolResetArguments }],
  ['STREAM_RESET_TOOL_BATCH_EMPTY_ARGS', { id: 'terminal-write', args: '' }],
  [
    'STREAM_RESET_TOOL_BATCH_PARTIAL',
    { id: 'terminal-write', args: '{"path":"terminal-tool.txt"' },
  ],
]);
const namedSseErrorFixtures = new Map([
  [
    'NAMED_SSE_ERROR_FLAT',
    'event: error\ndata: {"code":"invalid_api_key","message":"Invalid API key"}\n\n',
  ],
  ['NAMED_SSE_ERROR_MALFORMED', 'event: error\ndata: [DONE]\n\n'],
  [
    'NAMED_SSE_ERROR_WRAPPED',
    'data: {"error":{"code":"invalid_api_key","message":"Invalid API key"}}\n\n',
  ],
  ['NAMED_SSE_ERROR_CONTROL', ''],
]);
const blockerCause = 'The fixture tests failed because assertions did not match the file contents.';
const blockerFixtureSecret = 'sk-blocker-fixture-placeholder';
const readPagingFixture = Array.from(
  { length: 40 },
  (_, index) => `line-${index + 1}|${'界'.repeat(100)}`
).join('\n');
const readPagingNotice =
  /\n\n\[\.\.\. truncated, \d+ more lines; showing lines (\d+)-(\d+) of (\d+)\]$/u;
const python = ['python3', 'python'].find(
  command => spawnSync(command, ['--version'], { timeout: 3000 }).status === 0
);
const pytestAvailable =
  python && spawnSync(python, ['-m', 'pytest', '--version'], { timeout: 3000 }).status === 0;

type Message = { role: string; content: string | null; tool_call_id?: string };
type WireRequest = {
  stream?: boolean;
  model: string;
  messages: Message[];
  tools?: Array<{ function: { name: string } }>;
};
type FixtureTool = { id: string; name: string; args: Record<string, unknown> };
type Frame = {
  schemaVersion: number;
  sequence: number;
  sessionId: string | null;
  threadId: string | null;
  turnId: string | null;
  itemId?: string;
  type: string;
  status?: string;
  reasonCode?: string;
  reasonMessage?: string;
  receiptDigest?: string;
  metrics?: { llmRequests: number; toolCalls: number };
  content?: string;
  delta?: string;
};

function sendChunk(
  response: ServerResponse,
  delta: Record<string, unknown>,
  finishReason: 'stop' | 'tool_calls' | 'content_filter' | 'error' | 'length' | null = null,
  messageContent?: string,
  endTurn?: boolean
): void {
  response.write(
    'data: ' +
      JSON.stringify({
        id: 'print-fixture',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fixture',
        choices: [
          {
            index: 0,
            delta,
            finish_reason: finishReason,
            ...(endTurn === undefined ? {} : { end_turn: endTurn }),
            ...(messageContent === undefined ? {} : { message: { content: messageContent } }),
          },
        ],
      }) +
      '\n\n'
  );
}

function finishText(response: ServerResponse, content: string): void {
  if (content) sendChunk(response, { content });
  sendChunk(response, {}, 'stop');
  response.end('data: [DONE]\n\n');
}

function fixtureReceipt(body: WireRequest, id: string): ToolResult | undefined {
  const content = body.messages.find(message => message.tool_call_id === id)?.content;
  return content ? (JSON.parse(content) as ToolResult) : undefined;
}

function pytestFixtureTool(body: WireRequest): FixtureTool | undefined {
  const fixtures = [
    {
      id: 'passed',
      args: 'test_pass.py',
      success: true,
      exitCode: 0,
      verification: { status: 'passed' },
    },
    {
      id: 'failed',
      args: 'test_fail.py',
      success: false,
      exitCode: 1,
      verification: { status: 'failed' },
    },
    {
      id: 'pipeline',
      args: 'test_fail.py | tail -5',
      success: true,
      exitCode: 0,
      verification: { status: 'unverified', reason: 'shell_pipeline' },
    },
  ];
  for (const { id, args, success, exitCode, verification } of fixtures) {
    const receipt = fixtureReceipt(body, `fixture-pytest-${id}`);
    if (!receipt) {
      return {
        id: `fixture-pytest-${id}`,
        name: 'exec_command',
        args: { command: `${python} -m pytest -q ${args}` },
      };
    }
    expect(receipt).toMatchObject({
      success,
      metadata: { exitCode, verification: { kind: 'test', ...verification } },
    });
  }
  return undefined;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 12_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for process fixture');
    await new Promise(ready => setTimeout(ready, 10));
  }
}

describe('CLI automation events and model-only setup', () => {
  let rootDir: string;
  let cwd: string;
  let configDir: string;
  let baseUrl: string;
  let env: NodeJS.ProcessEnv;
  let releaseStream: (() => void) | undefined;
  let cancelling: boolean;
  let cancelProviderRequests: number;
  let upstreamAbortRequests: number;
  let streamResetRequests: number;
  let finalSnapshotRequests: number;
  let namedSseRequests: number;
  let resumeSawTool: boolean;
  let priorProcessId: string | undefined;
  let setupRequests: Array<{ model: string; authorization?: string }>;
  let setupResponse: (() => void) | undefined;
  let nextEndpointError: unknown;
  const children = new Set<ReturnType<typeof spawn>>();
  const server = createServer((request, response) => {
    void reply(request, response).catch(error => {
      nextEndpointError = error;
      response.destroy();
    });
  });

  async function reply(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === 'GET') {
      response.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
      return;
    }
    let bytes = '';
    for await (const chunk of request) bytes += chunk;
    const body = JSON.parse(bytes) as WireRequest;
    const prompt = body.messages.filter(message => message.role === 'user').at(-1)?.content ?? '';
    if (!body.stream) {
      setupRequests.push({ model: body.model, authorization: request.headers.authorization });
      if (request.headers.authorization !== 'Bearer ' + validCredential) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Invalid API key ' + secret } }));
      } else {
        setupResponse?.();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'setup-check',
            object: 'chat.completion',
            created: 1,
            model: 'fixture',
            choices: [
              { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } },
            ],
          })
        );
      }
      return;
    }
    if (prompt.startsWith('FINAL_SNAPSHOT_')) {
      const endTurnOnly = prompt === 'FINAL_SNAPSHOT_END_TURN_CONFLICT';
      const conflicts =
        prompt.endsWith('_CONFLICT') ||
        (prompt === 'FINAL_SNAPSHOT_RECOVERY' && finalSnapshotRequests === 0);
      finalSnapshotRequests++;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const visible = prompt.endsWith('_CONFLICT') ? snapshotReport : snapshotReport.slice(0, -2);
      sendChunk(response, { content: visible });
      sendChunk(
        response,
        {},
        endTurnOnly ? null : 'stop',
        conflicts ? conflictingReport : snapshotReport,
        endTurnOnly ? true : undefined
      );
      response.end('data: [DONE]\n\n');
      return;
    }
    if (prompt === 'UPSTREAM_ABORT_RETRY') {
      if (++upstreamAbortRequests === 1) {
        response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
        response.end(JSON.stringify({ error: { message: 'The upstream aborted the request' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      finishText(response, 'Recovered after the upstream request failure.');
      return;
    }
    if (prompt === 'PROVIDER_FAILURE') {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ error: { message: 'Upstream cancelled', type: 'auth_error' } })
      );
      return;
    }
    if (prompt === 'CANCEL_PROVIDER') {
      cancelling = true;
      cancelProviderRequests++;
      return;
    }
    const namedErrorFrame = namedSseErrorFixtures.get(prompt);
    if (namedErrorFrame !== undefined) {
      namedSseRequests++;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (body.messages.some(message => message.tool_call_id === 'named-sse-write')) {
        finishText(response, 'Received the tool result.');
        return;
      }
      sendChunk(
        response,
        {
          tool_calls: [
            {
              id: 'named-sse-write',
              index: 0,
              type: 'function',
              function: { name: 'write_file', arguments: finishedToolResetArguments },
            },
          ],
        },
        'tool_calls'
      );
      response.end(namedErrorFrame + 'data: [DONE]\n\n');
      return;
    }
    const terminalTool = finishedToolResetFixtures.get(prompt);
    if (terminalTool) {
      if (++streamResetRequests === 1) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        sendChunk(
          response,
          {
            content: finishedResetText,
            tool_calls: [
              {
                id: terminalTool.id,
                index: 0,
                type: 'function',
                function: { name: 'write_file', arguments: terminalTool.args },
              },
            ],
          },
          'tool_calls'
        );
        releaseStream = () => response.socket!.resetAndDestroy();
      } else if (
        body.messages.some(
          message => message.role === 'tool' && message.tool_call_id === terminalTool.id
        )
      ) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        finishText(response, 'Received the terminal tool receipt.');
      } else {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Retry refused', type: 'auth_error' } }));
      }
      return;
    }
    if (
      [
        'STREAM_RESET_FINAL',
        'STREAM_RESET_FINAL_SNAPSHOT',
        'STREAM_RESET_FINAL_WITH_TOOL',
        'STREAM_RESET_CONTENT_FILTER',
        'STREAM_ERROR_FINAL',
      ].includes(prompt)
    ) {
      if (++streamResetRequests === 1) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const snapshot = prompt === 'STREAM_RESET_FINAL_SNAPSHOT';
        const filtered = prompt === 'STREAM_RESET_CONTENT_FILTER';
        if (snapshot) sendChunk(response, { content: finishedResetPrefix });
        sendChunk(
          response,
          {
            ...(snapshot ? {} : { content: finishedResetText }),
            ...((filtered || prompt === 'STREAM_RESET_FINAL_WITH_TOOL') && {
              tool_calls: [
                {
                  id: 'uncommitted-write',
                  index: 0,
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ path: 'interrupted.txt', content: 'uncommitted' }),
                  },
                },
              ],
            }),
          },
          filtered ? 'content_filter' : 'stop',
          snapshot ? finishedResetText : undefined
        );
        releaseStream =
          prompt === 'STREAM_ERROR_FINAL'
            ? () =>
                response.end(
                  'data: ' +
                    JSON.stringify({ error: { message: 'Provider rejected stream' } }) +
                    '\n\n'
                )
            : () => response.socket!.resetAndDestroy();
      } else if (prompt === 'STREAM_RESET_CONTENT_FILTER') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        finishText(response, finishedResetText + ' Unexpected retry.');
      } else {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Retry refused', type: 'auth_error' } }));
      }
      return;
    }
    if (['STREAM_RESET', 'STREAM_RESET_RECOVERY', 'STREAM_RESET_DIVERGENT'].includes(prompt)) {
      if (++streamResetRequests === 1) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        sendChunk(response, {
          tool_calls: [
            {
              id: 'uncommitted-write',
              index: 0,
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({ path: 'interrupted.txt', content: 'uncommitted' }),
              },
            },
          ],
        });
        sendChunk(response, { content: partialResetText });
        releaseStream = () => response.socket!.resetAndDestroy();
      } else if (prompt === 'STREAM_RESET_RECOVERY') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        finishText(response, partialResetText + ' Recovered.');
      } else if (prompt === 'STREAM_RESET_DIVERGENT') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        if (streamResetRequests === 2) {
          sendChunk(
            response,
            {
              content: 'A different reply generated by the retry.',
              tool_calls: [
                {
                  id: 'divergent-write',
                  index: 0,
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ path: 'interrupted.txt', content: 'divergent' }),
                  },
                },
              ],
            },
            'tool_calls'
          );
          response.end('data: [DONE]\n\n');
        } else {
          finishText(response, 'Finished after the divergent write.');
        }
      } else {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Retry refused', type: 'auth_error' } }));
      }
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (prompt === 'CHECK_RESET_CONTEXT') {
      const retained = body.messages.filter(
        message => message.role === 'assistant' && message.content === partialResetText
      );
      finishText(response, 'Recovered partial replies: ' + retained.length);
      return;
    }
    if (prompt === 'STREAM_PROOF') {
      sendChunk(response, { reasoning_content: 'hidden fixture reasoning' });
      sendChunk(response, { content: 'Streaming proof' });
      releaseStream = () => finishText(response, ' continued');
      return;
    }
    if (prompt === 'CONTINUE_NOTE') {
      resumeSawTool = body.messages.some(message => message.tool_call_id === 'fixture-call');
      finishText(response, resumeSawTool ? 'Recovered the prior tool' : 'Prior tool missing');
      return;
    }
    if (prompt === 'FINISH_ERROR_TEXT' || prompt === 'FINISH_ERROR_TOOL') {
      if (body.messages.some(message => message.tool_call_id === 'finished-error-write')) {
        finishText(response, 'Received the tool receipt.');
        return;
      }
      sendChunk(response, { content: 'Visible reply before upstream failure.' });
      if (prompt === 'FINISH_ERROR_TOOL') {
        sendChunk(response, {
          tool_calls: [
            {
              id: 'finished-error-write',
              index: 0,
              type: 'function',
              function: { name: 'write_file', arguments: finishedToolResetArguments },
            },
          ],
        });
      }
      sendChunk(response, {}, 'error');
      response.end('data: [DONE]\n\n');
      return;
    }
    const priorTool = body.messages.some(message => message.tool_call_id === 'fixture-call');
    let tool: FixtureTool | undefined;
    if (prompt === 'LAGGED_PROCESS_OUTPUT') {
      const initial = fixtureReceipt(body, 'lag-start');
      const polled = fixtureReceipt(body, 'lag-read');
      if (!initial) {
        tool = {
          id: 'lag-start',
          name: 'exec_command',
          args: {
            command: `exec '${process.execPath}' lag-fixture.cjs`,
            interactive: true,
            yieldMs: 0,
            maxOutput: 1024,
          },
        };
      } else if (!polled) {
        expect(initial).toMatchObject({
          output: '',
          metadata: { processId: expect.any(String), processStatus: 'running' },
        });
        priorProcessId = initial.metadata?.processId as string;
        writeFileSync(join(cwd, 'release-lagged-output'), '');
        await waitFor(() => existsSync(join(cwd, 'lag-fixture.pid')));
        const pid = Number(readFileSync(join(cwd, 'lag-fixture.pid'), 'utf8'));
        await waitFor(() => {
          try {
            process.kill(pid, 0);
            return false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            return true;
          }
        });
        tool = {
          id: 'lag-read',
          name: 'process_session',
          args: { processId: priorProcessId, action: 'poll' },
        };
      } else {
        const { output, metadata } = polled;
        const tailPreserved =
          output.startsWith('LAG_START') &&
          output.includes('[stderr]\nLAG_TAIL_FAILURE') &&
          output.includes('process output truncated') &&
          !output.includes('\uFFFD') &&
          Buffer.byteLength(output) <= 1024 &&
          metadata?.processId === priorProcessId &&
          metadata?.outputTruncated === true &&
          metadata?.exitCode === 7;
        finishText(response, tailPreserved ? 'Saw the failing tail' : 'Failing tail missing');
        return;
      }
    } else if (prompt.startsWith('ONESHOT_OUTPUT_TAIL')) {
      const result = fixtureReceipt(body, 'oneshot-tail');
      if (!result) {
        tool = {
          id: 'oneshot-tail',
          name: 'exec_command',
          args: {
            command: `exec '${process.execPath}' oneshot-fixture.cjs`,
            ...(prompt.endsWith('1024') ? { maxOutput: 1024 } : {}),
          },
        };
      } else {
        const { output, metadata } = result;
        const tailPreserved =
          !result.success &&
          metadata?.exitCode === 7 &&
          output.includes('[stderr]\nONE_SHOT_DIAGNOSTIC') &&
          output.includes('[stdout]\nONE_SHOT_HEADER') &&
          output.includes(prompt.endsWith('1024') ? 'stdout truncated' : 'truncated') &&
          output.endsWith('ONE_SHOT_ASSERTION_FAILURE') &&
          !output.includes('\uFFFD') &&
          Buffer.byteLength(output) <= (prompt.endsWith('1024') ? 1024 : 4096) &&
          Buffer.byteLength(JSON.stringify(result)) <= 4096;
        finishText(
          response,
          tailPreserved ? 'One-shot diagnosis received' : 'One-shot diagnosis missing'
        );
        return;
      }
    } else if (prompt === 'VERIFY_PYTEST') {
      tool = pytestFixtureTool(body);
    } else if (prompt.startsWith('ONESHOT_CLEANUP ') && !priorTool) {
      tool = {
        id: 'fixture-call',
        name: 'exec_command',
        args: {
          command: `exec '${process.execPath}' cleanup-fixture.cjs`,
          timeout: prompt.endsWith('timeout') ? 800 : 10_000,
        },
      };
    } else if (prompt === 'RESUMABLE_OUTPUT_LIMIT') {
      if (priorTool) {
        expect(fixtureReceipt(body, 'fixture-call')).toMatchObject({
          success: false,
          metadata: { exitCode: 7 },
        });
        sendChunk(response, { content: 'The test exited with 7.' }, 'length');
        response.end('data: [DONE]\n\n');
        return;
      }
      tool = {
        id: 'fixture-call',
        name: 'exec_command',
        args: { command: 'node output-limit.cjs' },
      };
    } else if (prompt.startsWith('SHELL_EXIT_FIXTURE ') && !priorTool) {
      tool = {
        id: 'fixture-call',
        name: 'exec_command',
        args: {
          command: 'node shell-exit.cjs',
          ...(prompt.endsWith('timeout') ? { timeout: 200 } : {}),
        },
      };
    } else if (prompt.startsWith('PROCESS_')) {
      tool = processFixtureTool(body, prompt);
      if (['PROCESS_INTERRUPT', 'PROCESS_OUTPUT_DISCONNECT'].includes(prompt) && !tool) {
        cancelling = true;
        if (prompt === 'PROCESS_OUTPUT_DISCONNECT') {
          releaseStream = () => sendChunk(response, { content: 'Write to the closed pipe' });
        }
        return;
      }
    } else if (prompt === 'BLOCKED_READ' && !priorTool) {
      tool = {
        id: 'fixture-call',
        name: 'exec_command',
        args: { cwd: '../outside', command: 'pwd' },
      };
    } else if (
      prompt === 'REPORT_BLOCKER' &&
      !body.messages.some(message => message.tool_call_id === 'fixture-blocker')
    ) {
      tool = {
        id: priorTool ? 'fixture-blocker' : 'fixture-call',
        name: 'todo_write',
        args: {
          todos: [
            { content: 'Run fixture tests', activeForm: 'Running tests', status: 'in_progress' },
          ],
          ...(priorTool
            ? { blockedReason: `${blockerCause} API_KEY=${blockerFixtureSecret}` }
            : {}),
        },
      };
    } else if (['ADD_NOTE', 'SETUP_TASK', 'NEEDS_APPROVAL'].includes(prompt) && !priorTool) {
      tool = {
        id: 'fixture-call',
        name: 'write_file',
        args: { path: 'note.txt', content: 'Verified note\n' },
      };
    } else if (
      prompt === 'SETUP_TASK' &&
      !body.messages.some(message => message.tool_call_id === 'fixture-check')
    ) {
      tool = { id: 'fixture-check', name: 'exec_command', args: { command: 'npm test' } };
    } else if (prompt === 'READ_FILE_PAGES') {
      const serialized = body.messages
        .filter(message => message.tool_call_id?.startsWith('read-page-'))
        .map(message => message.content ?? '');
      const pages = serialized.map(message => JSON.parse(message) as ToolResult);
      const range = pages.at(-1)?.output.match(readPagingNotice);
      if (pages.length) {
        const combined = pages.map(page => page.output.replace(readPagingNotice, '')).join('\n');
        if (
          pages.some(page => !page.success) ||
          serialized.some(message => Buffer.byteLength(message, 'utf8') > 4_096) ||
          (combined !== readPagingFixture &&
            (!range || !readPagingFixture.startsWith(combined + '\n')))
        ) {
          finishText(response, 'File page is oversized, incomplete, or has an invalid line range.');
          return;
        }
        if (combined === readPagingFixture) {
          finishText(response, 'READ_FILE_PAGES_COMPLETE');
          return;
        }
      }
      tool = {
        id: `read-page-${pages.length + 1}`,
        name: 'read_file',
        args: { path: 'numbered.ts', offset: range ? Number(range[2]) + 1 : 1, maxLines: 100 },
      };
    }
    if (tool) {
      sendChunk(response, {
        tool_calls: [
          {
            id: tool.id,
            index: 0,
            type: 'function',
            function: { name: tool.name, arguments: JSON.stringify(tool.args) },
          },
        ],
      });
      sendChunk(response, {}, 'tool_calls');
      response.end('data: [DONE]\n\n');
      return;
    }
    const blocker = body.messages.find(message => message.tool_call_id === 'fixture-blocker');
    if (prompt === 'REPORT_BLOCKER' && blocker?.content) {
      finishText(response, (JSON.parse(blocker.content) as { output: string }).output);
      return;
    }
    finishText(response, 'Done');
  }

  function processFixtureTool(body: WireRequest, prompt: string): FixtureTool | undefined {
    if (prompt === 'PROCESS_RESUME') {
      const rejected = fixtureReceipt(body, 'fixture-foreign');
      if (rejected) {
        expect(rejected).toMatchObject({
          success: false,
          error: expect.stringContaining('expired'),
        });
        return undefined;
      }
      return {
        id: 'fixture-foreign',
        name: 'process_session',
        args: { processId: priorProcessId, action: 'poll' },
      };
    }
    const launched = fixtureReceipt(body, 'fixture-process');
    if (!launched) {
      expect(body.tools?.map(tool => tool.function.name)).toContain('process_session');
      return {
        id: 'fixture-process',
        name: 'exec_command',
        args: {
          command:
            prompt === 'PROCESS_DIALOGUE'
              ? 'npm test --silent'
              : `exec '${process.execPath}' process-fixture.cjs`,
          interactive: true,
          yieldMs: prompt === 'PROCESS_DIALOGUE' ? 0 : 2_000,
        },
      };
    }
    expect(launched).toMatchObject({
      success: true,
      metadata: { processId: expect.any(String), processStatus: 'running' },
    });
    expect(launched.metadata?.exitCode).toBeUndefined();
    expect(launched.metadata?.verification).toBeUndefined();
    priorProcessId = launched.metadata?.processId as string;
    if (prompt !== 'PROCESS_DIALOGUE') {
      expect(launched.output).toContain('READY');
      return undefined;
    }

    expect(launched.output).toBe('');
    let readyOutput = '';
    let compressed = false;
    for (
      let attempt = 0;
      attempt < 4 && (!readyOutput.includes('READY') || !compressed);
      attempt++
    ) {
      const id = `fixture-ready-${attempt}`;
      const polled = fixtureReceipt(body, id);
      if (!polled) {
        writeFileSync(join(cwd, 'release-process-output'), '');
        return {
          id,
          name: 'process_session',
          args: { processId: priorProcessId, action: 'poll', yieldMs: 2_000 },
        };
      }
      expect(polled).toMatchObject({
        success: true,
        metadata: { processId: priorProcessId, processStatus: 'running' },
      });
      readyOutput += polled.output;
      compressed ||= polled.metadata?.modelVisibleCompressed === true;
    }
    expect(readyOutput).toContain('READY');
    expect(compressed).toBe(true);

    const written = fixtureReceipt(body, 'fixture-input');
    if (!written) {
      return {
        id: 'fixture-input',
        name: 'process_session',
        args: { processId: priorProcessId, action: 'write', input: 'ping\n', yieldMs: 2_000 },
      };
    }
    expect(written).toMatchObject({
      success: true,
      metadata: { processId: priorProcessId, inputQueued: true },
    });
    let terminal = written;
    let output = written.output;
    for (
      let attempt = 0;
      attempt < 4 && terminal.metadata?.processStatus === 'running';
      attempt++
    ) {
      const id = `fixture-exit-${attempt}`;
      const polled = fixtureReceipt(body, id);
      if (!polled) {
        return {
          id,
          name: 'process_session',
          args: { processId: priorProcessId, action: 'poll', yieldMs: 2_000 },
        };
      }
      terminal = polled;
      output += polled.output;
    }
    expect(terminal).toMatchObject({
      success: true,
      metadata: { processId: priorProcessId, processStatus: 'exited', exitCode: 0 },
    });
    expect(terminal.metadata?.verification).toBeUndefined();
    expect(output.match(/GOT:ping/gu)).toHaveLength(1);
    return undefined;
  }

  function start(command: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    const child = spawn(command, args, {
      cwd,
      env: { ...env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => (stdout += data));
    child.stderr.setEncoding('utf8').on('data', data => (stderr += data));
    const timeout = setTimeout(() => child.kill('SIGKILL'), 27_000);
    const done = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }>((resolveExit, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        clearTimeout(timeout);
        children.delete(child);
        resolveExit({ code, signal, stdout, stderr });
      });
    });
    child.stdin.on('error', () => undefined);
    return {
      child,
      done,
      get stdout() {
        return stdout;
      },
    };
  }

  function orion(args: string[], preload?: string) {
    const run = start(process.execPath, [
      ...runtimeFlags,
      ...(preload ? ['--require', preload] : []),
      entry,
      ...args,
    ]);
    run.child.stdin.end();
    return run;
  }

  async function jsonLines(args: string[], preload?: string) {
    const result = await orion(['--print', '--output-format', 'jsonl', ...args], preload).done;
    return { ...result, ...parseProtocol(result.stdout) };
  }

  function parseProtocol(stdout: string) {
    const frames = stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as Frame);
    const terminal = frames.at(-1);
    expect(frames).toEqual(
      frames.map((_, index) => expect.objectContaining({ schemaVersion: 1, sequence: index + 1 }))
    );
    expect(terminal?.type).toBe('result');
    expect(frames.filter(frame => frame.type === 'result')).toHaveLength(1);
    return { frames, terminal: terminal! };
  }

  function configure(): void {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'orion.yaml'),
      [
        'providers:',
        '  - id: fixture',
        '    baseUrl: ' + baseUrl,
        '    apiKey: "$ORION_FIXTURE_CREDENTIAL"',
        '    protocol: openai-completions',
        'models:',
        '  - id: fixture',
        '    provider: fixture',
        '    model: fixture',
        'defaultModel: fixture',
        '',
      ].join('\n')
    );
  }

  function writeWaitingProcessFixture(): void {
    writeFileSync(
      join(cwd, 'process-fixture.cjs'),
      `
      require('node:fs').writeFileSync('fixture.pid', String(process.pid));
      process.stdout.write('READY\\n');
      process.stdin.resume();
      setTimeout(() => process.exit(0), 20_000);
    `
    );
  }

  function savedPrintEvents() {
    const logs = readdirSync(configDir, { encoding: 'utf8', recursive: true }).filter(path =>
      path.endsWith('.events.v1.jsonl')
    );
    expect(logs).toHaveLength(1);
    return readFileSync(join(configDir, logs[0]), 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line).event);
  }

  beforeAll(async () => {
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
    baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
  });

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'orion-cli-contract-'));
    cwd = join(rootDir, 'workspace');
    configDir = join(rootDir, 'profile');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'initial.txt'), 'Fixture read\n');
    env = {
      ...process.env,
      ORION_CODE_CONFIG_DIR: configDir,
      ORION_CODE_DISABLE_ENV_FILES: '1',
      ORION_FIXTURE_CREDENTIAL: validCredential,
      TS_NODE_PROJECT: join(root, 'tsconfig.json'),
      TERM: 'xterm-256color',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    };
    releaseStream = undefined;
    cancelling = false;
    cancelProviderRequests = 0;
    upstreamAbortRequests = 0;
    streamResetRequests = 0;
    finalSnapshotRequests = 0;
    namedSseRequests = 0;
    resumeSawTool = false;
    priorProcessId = undefined;
    setupRequests = [];
    setupResponse = undefined;
    nextEndpointError = undefined;
  });

  afterEach(() => {
    for (const child of children) child.kill('SIGKILL');
    server.closeAllConnections();
    rmSync(rootDir, { recursive: true, force: true });
    expect(nextEndpointError).toBeUndefined();
  });

  afterAll(async () => {
    await new Promise<void>(ready => server.close(() => ready()));
  });

  test.each(['FINISH_ERROR_TEXT', 'FINISH_ERROR_TOOL'])(
    'preserves the visible reply and fails on an explicit provider error finish (%s)',
    async prompt => {
      configure();
      const run = await jsonLines([prompt]);
      expect({
        code: run.code,
        status: run.terminal.status,
        reasonCode: run.terminal.reasonCode,
        metrics: run.terminal.metrics,
        calls: run.frames.filter(frame => frame.type === 'tool.started').length,
        replies: run.frames
          .filter(frame => frame.type === 'item.completed')
          .map(frame => frame.content),
        artifact: existsSync(join(cwd, 'terminal-tool.txt')),
      }).toEqual({
        code: 1,
        status: 'failed',
        reasonCode: 'provider_stream_incomplete',
        metrics: { llmRequests: 1, toolCalls: 0 },
        calls: 0,
        replies: ['Visible reply before upstream failure.'],
        artifact: false,
      });
    }
  );

  test('streams a real assistant delta before the provider completes and omits reasoning', async () => {
    configure();
    const run = orion(['-p', '--output-format=jsonl', 'STREAM_PROOF']);
    await waitFor(() => Boolean(releaseStream) && run.stdout.includes('"type":"item.delta"'));
    expect(run.stdout).not.toContain('"type":"result"');
    releaseStream!();
    const result = await run.done;
    const { frames, terminal } = parseProtocol(result.stdout);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('hidden fixture reasoning');
    expect(frames.find(frame => frame.type === 'item.completed')?.content).toBe(
      'Streaming proof continued'
    );
    expect(terminal).toMatchObject({
      exitCode: 0,
      status: 'completed',
      reasonCode: 'completed',
      metrics: { llmRequests: 1, toolCalls: 0 },
    });
    expect(terminal.sessionId).toBeTruthy();
    expect(terminal.turnId).toBeTruthy();
    expect(terminal.reasonMessage).toBeUndefined();
  });

  test('retries when an HTTP 503 says the upstream aborted the request', async () => {
    configure();
    const run = await jsonLines(['UPSTREAM_ABORT_RETRY']);
    expect({
      requests: upstreamAbortRequests,
      code: run.code,
      status: run.terminal.status,
      reasonCode: run.terminal.reasonCode,
      replies: run.frames
        .filter(frame => frame.type === 'item.completed')
        .map(frame => frame.content),
    }).toEqual({
      requests: 2,
      code: 0,
      status: 'completed',
      reasonCode: 'completed',
      replies: ['Recovered after the upstream request failure.'],
    });
  });

  test('streams a write receipt and resumes the same Thread without replaying tools', async () => {
    configure();
    const first = await jsonLines(['ADD_NOTE']);
    const startTool = first.frames.find(frame => frame.type === 'tool.started');
    expect(first.code).toBe(0);
    expect(first.terminal.metrics).toEqual({ llmRequests: 2, toolCalls: 1 });
    expect(startTool).toMatchObject({ name: 'write_file', turnId: first.terminal.turnId });
    const tool = first.frames.find(frame => frame.type === 'tool.finished');
    expect(tool).toMatchObject({
      itemId: startTool?.itemId,
      name: 'write_file',
      status: 'completed',
      receiptDigest: expect.any(String),
    });
    expect(tool).not.toHaveProperty('exitCode');
    const note = join(cwd, 'note.txt');
    expect(readFileSync(note, 'utf8')).toBe('Verified note\n');
    const writtenAt = statSync(note).mtimeMs;
    const second = await jsonLines(['--resume', first.terminal.sessionId!, 'CONTINUE_NOTE']);
    expect(second.code).toBe(0);
    expect(second.frames[0]).toMatchObject({ type: 'thread.ready', resumed: true });
    expect(second.terminal).toMatchObject({
      sessionId: first.terminal.sessionId,
      threadId: first.terminal.threadId,
      status: 'completed',
      metrics: { llmRequests: 1, toolCalls: 0 },
    });
    expect(second.terminal.turnId).not.toBe(first.terminal.turnId);
    expect(second.frames.some(frame => frame.type === 'tool.started')).toBe(false);
    expect(resumeSawTool).toBe(true);
    expect(statSync(note).mtimeMs).toBe(writtenAt);
  });

  test.each([
    { scenario: 'zero', status: 'completed', childCode: 0 },
    { scenario: 'nonzero', status: 'failed', childCode: 7 },
    { scenario: 'exits-124', status: 'failed', childCode: 124 },
    { scenario: 'timeout', status: 'failed', childCode: undefined },
  ])('reports the one-shot shell exit in Print JSONL for $scenario', async testCase => {
    configure();
    writeFileSync(
      join(cwd, 'shell-exit.cjs'),
      testCase.childCode === undefined
        ? 'setTimeout(() => {}, 10_000);'
        : `process.exitCode = ${testCase.childCode};`
    );
    const run = await jsonLines([`SHELL_EXIT_FIXTURE ${testCase.scenario}`]);
    expect(run.code).toBe(0);
    expect(run.terminal).toMatchObject({
      status: 'completed',
      exitCode: 0,
      metrics: { llmRequests: 2, toolCalls: 1 },
    });
    const tool = run.frames.find(frame => frame.type === 'tool.finished');
    expect(tool).toMatchObject({
      itemId: run.frames.find(frame => frame.type === 'tool.started')?.itemId,
      name: 'exec_command',
      status: testCase.status,
      receiptDigest: expect.any(String),
    });
    if (testCase.childCode === undefined) {
      expect(tool).toHaveProperty('timedOut', true);
      expect(tool).not.toHaveProperty('exitCode');
      const failed = savedPrintEvents().find(
        event => event.itemId === tool?.itemId && event.payload.type === 'item.failed'
      );
      expect(JSON.parse(failed.payload.data.receipt)).toMatchObject({
        digest: tool?.receiptDigest,
        result: { success: false, metadata: { timedOut: true } },
      });
    } else {
      expect(tool).toHaveProperty('exitCode', testCase.childCode);
      expect(tool).not.toHaveProperty('timedOut');
    }
    expect(tool).not.toHaveProperty('processId');
  });

  (process.platform === 'win32' ? test.skip : test).each(['timeout', 'cancel'])(
    'cleans up a one-shot process group after %s',
    async action => {
      configure();
      writeFileSync(
        join(cwd, 'cleanup-fixture.cjs'),
        `
        const { spawn } = require('node:child_process');
        const { writeFileSync } = require('node:fs');
        if (process.argv[2] === 'child') {
          process.once('SIGTERM', () => {
            setTimeout(() => {
              writeFileSync('cleanup-late.txt', 'The child kept running.');
              process.exit(0);
            }, 250);
          });
          writeFileSync('cleanup-ready.txt', 'ready');
          setTimeout(() => process.exit(0), 4000);
        } else {
          spawn(process.execPath, [__filename, 'child'], { stdio: 'ignore' });
          setInterval(() => {}, 1000);
        }
        `
      );
      const run = orion(['-p', '--output-format=jsonl', `ONESHOT_CLEANUP ${action}`]);
      await waitFor(() => existsSync(join(cwd, 'cleanup-ready.txt')));
      if (action === 'cancel') run.child.kill('SIGINT');
      const { code, stdout } = await run.done;
      const { frames, terminal } = parseProtocol(stdout);
      expect(frames.filter(frame => frame.type === 'tool.started')).toHaveLength(1);
      if (action === 'timeout') {
        expect(code).toBe(0);
        expect(frames).toContainEqual(
          expect.objectContaining({ type: 'tool.finished', name: 'exec_command', status: 'failed' })
        );
        expect(terminal.status).toBe('completed');
      } else {
        expect(code).toBe(130);
        expect(terminal).toMatchObject({ status: 'cancelled', reasonCode: 'cancelled' });
      }
      await new Promise(done => setTimeout(done, 650));
      expect(existsSync(join(cwd, 'cleanup-late.txt'))).toBe(false);
    }
  );

  test('keeps the same process handle through tool-result compaction and Print JSONL', async () => {
    configure();
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify({ scripts: { test: 'node process-fixture.cjs' } })
    );
    writeFileSync(
      join(cwd, 'process-fixture.cjs'),
      `
      const { existsSync } = require('node:fs');
      const input = require('node:readline').createInterface({ input: process.stdin });
      const release = setInterval(() => {
        if (!existsSync('release-process-output')) return;
        clearInterval(release);
        process.stdout.write('READY\\n' + 'x'.repeat(12_288));
      }, 10);
      input.once('line', line => {
        input.close();
        process.stdin.destroy();
        process.stdout.write('GOT:' + line + '\\n');
      });
    `
    );
    const run = await jsonLines(['PROCESS_DIALOGUE']);
    expect(run.code).toBe(0);
    expect(run.frames.filter(frame => frame.type === 'tool.finished').slice(0, 2)).toEqual([
      expect.objectContaining({
        name: 'exec_command',
        processId: priorProcessId,
        processStatus: 'running',
      }),
      expect.objectContaining({
        name: 'process_session',
        processId: priorProcessId,
        processStatus: 'running',
      }),
    ]);
    expect(run.frames).toContainEqual(
      expect.objectContaining({
        type: 'tool.finished',
        name: 'process_session',
        processId: priorProcessId,
        processStatus: 'exited',
        exitCode: 0,
      })
    );
  });

  (pytestAvailable ? test : test.skip)(
    'preserves direct pytest evidence and rejects a masked pipeline',
    async () => {
      configure();
      env.PYTEST_DISABLE_PLUGIN_AUTOLOAD = '1';
      writeFileSync(join(cwd, 'test_pass.py'), 'def test_ok():\n    assert 2 + 2 == 4\n');
      writeFileSync(join(cwd, 'test_fail.py'), 'def test_mismatch():\n    assert 2 + 2 == 5\n');
      const run = await jsonLines(['VERIFY_PYTEST']);
      expect(run.code).toBe(0);
      expect(run.terminal.metrics?.toolCalls).toBe(3);
    }
  );

  test.each(['PROCESS_IDLE', 'PROCESS_INTERRUPT'])(
    'reaps children after %s and rejects handles on resume',
    async prompt => {
      configure();
      writeWaitingProcessFixture();
      const run = orion(['-p', '--output-format=jsonl', prompt]);
      if (prompt === 'PROCESS_INTERRUPT') {
        await waitFor(() => cancelling);
        run.child.kill('SIGINT');
      }
      const ended = await run.done;
      const first = parseProtocol(ended.stdout);
      expect(ended.code).toBe(prompt === 'PROCESS_INTERRUPT' ? 130 : 0);
      expect(first.frames).toContainEqual(
        expect.objectContaining({
          type: 'tool.finished',
          processId: priorProcessId,
          processStatus: 'running',
        })
      );
      expect(() => process.kill(Number(readFileSync(join(cwd, 'fixture.pid'), 'utf8')), 0)).toThrow(
        /ESRCH/u
      );
      if (prompt === 'PROCESS_IDLE') {
        const resumed = await jsonLines(['--resume', first.terminal.sessionId!, 'PROCESS_RESUME']);
        expect(resumed.code).toBe(0);
        expect(resumed.terminal.turnId).not.toBe(first.terminal.turnId);
        expect(resumed.frames).toContainEqual(
          expect.objectContaining({
            type: 'tool.finished',
            name: 'process_session',
            status: 'failed',
          })
        );
      }
    }
  );

  test('reads the full file through byte-limited pages without skipping lines', async () => {
    configure();
    const file = join(cwd, 'numbered.ts');
    writeFileSync(file, readPagingFixture);
    const run = await jsonLines(['READ_FILE_PAGES']);
    expect(run.code).toBe(0);
    expect(
      run.frames.filter(frame => frame.type === 'item.completed').map(frame => frame.content)
    ).toEqual(['READ_FILE_PAGES_COMPLETE']);
    expect(run.terminal.metrics).toEqual({ llmRequests: 5, toolCalls: 4 });
    expect(readFileSync(file, 'utf-8')).toBe(readPagingFixture);
  });

  test('uses strict incomplete exits for a blocked tool and preserves legacy JSON status', async () => {
    configure();
    mkdirSync(join(rootDir, 'outside'));
    const blocked = await jsonLines(['BLOCKED_READ']);
    expect(blocked.terminal).toMatchObject({
      status: 'incomplete',
      reasonCode: 'blocked',
      resumable: true,
      exitCode: 2,
      metrics: { llmRequests: 1, toolCalls: 1 },
    });
    expect(blocked.code).toBe(2);
    const tool = blocked.frames.find(frame => frame.type === 'tool.finished');
    expect(tool).toMatchObject({ name: 'exec_command' });
    expect(tool).not.toHaveProperty('exitCode');
    expect((await orion(['-p', '--strict-exit', 'BLOCKED_READ']).done).code).toBe(2);
    expect((await orion(['-p', '--output-format', 'json', 'BLOCKED_READ']).done).code).toBe(0);
  });

  test('reports a provider output limit as resumable without repeating the failed command', async () => {
    configure();
    writeFileSync(
      join(cwd, 'output-limit.cjs'),
      `require('node:fs').appendFileSync('output-limit-count', 'run\\n'); process.exitCode = 7;`
    );

    const first = await jsonLines(['RESUMABLE_OUTPUT_LIMIT']);
    expect(first.code).toBe(1);
    expect(first.terminal).toMatchObject({
      status: 'failed',
      reasonCode: 'provider_output_limit',
      resumable: true,
      exitCode: 1,
      metrics: { llmRequests: 2, toolCalls: 1 },
    });
    expect(first.frames).toContainEqual(
      expect.objectContaining({ type: 'tool.finished', name: 'exec_command', exitCode: 7 })
    );

    const resumed = await jsonLines(['--resume', first.terminal.sessionId!, 'CONTINUE_NOTE']);
    expect(resumed.code).toBe(0);
    expect(resumed.terminal).toMatchObject({
      sessionId: first.terminal.sessionId,
      status: 'completed',
      resumable: false,
      metrics: { llmRequests: 1, toolCalls: 0 },
    });
    expect(resumed.frames).toContainEqual(
      expect.objectContaining({ type: 'item.completed', content: 'Recovered the prior tool' })
    );
    expect(readFileSync(join(cwd, 'output-limit-count'), 'utf-8')).toBe('run\n');
  });

  test('returns a normal final answer with redacted blocker context', async () => {
    configure();
    const blocked = await jsonLines(['REPORT_BLOCKER']);
    expect(blocked.code).toBe(0);
    expect(blocked.terminal).toMatchObject({
      status: 'completed',
      reasonCode: 'completed',
      metrics: { llmRequests: 3, toolCalls: 2 },
    });
    expect(blocked.stdout).toContain(blockerCause);
    expect(blocked.stdout).toContain('API_KEY=[REDACTED_SECRET]');
    expect(blocked.stdout).not.toContain(blockerFixtureSecret);
  });

  test.each([
    ['FINAL_SNAPSHOT_CONFLICT', false, 2],
    ['FINAL_SNAPSHOT_END_TURN_CONFLICT', false, 2],
    ['FINAL_SNAPSHOT_RECOVERY', true, 2],
    ['FINAL_SNAPSHOT_MATCH', true, 1],
  ] as const)(
    'checks final snapshots before saving a report (%s)',
    async (prompt, ok, requests) => {
      configure();
      const output = join(cwd, 'report.json');
      const previous = '{"verdict":"reviewed"}\n';
      writeFileSync(output, previous);
      writeFileSync(
        join(cwd, 'schema.json'),
        JSON.stringify({
          type: 'object',
          properties: { verdict: { type: 'string' } },
          required: ['verdict'],
          additionalProperties: false,
        })
      );

      const result = await jsonLines([
        '--output-schema',
        'schema.json',
        '-o',
        'report.json',
        prompt,
      ]);
      expect({
        code: result.code,
        status: result.terminal.status,
        reason: result.terminal.reasonCode,
        requests: finalSnapshotRequests,
        chunks: result.frames
          .filter(frame => frame.type === 'item.delta')
          .map(frame => frame.delta)
          .join(''),
        replies: result.frames
          .filter(frame => frame.type === 'item.completed')
          .map(frame => frame.content),
        file: readFileSync(output, 'utf8'),
      }).toEqual({
        code: ok ? 0 : 1,
        status: ok ? 'completed' : 'failed',
        reason: ok ? 'completed' : 'provider_stream_incomplete',
        requests,
        chunks: snapshotReport,
        replies: [snapshotReport],
        file: ok ? snapshotReport + '\n' : previous,
      });
    }
  );

  test.each([
    ['STREAM_RESET', 'failed', 'provider_stream_incomplete', 1, partialResetText],
    ['STREAM_RESET_RECOVERY', 'completed', 'completed', 0, partialResetText + ' Recovered.'],
    ['STREAM_RESET_DIVERGENT', 'failed', 'provider_stream_incomplete', 1, partialResetText],
  ] as const)(
    'handles a TCP reset after a visible model delta (%s)',
    async (prompt, status, reasonCode, code, visibleReply) => {
      configure();
      const run = orion(['-p', '--output-format=jsonl', prompt]);
      await waitFor(() => Boolean(releaseStream) && run.stdout.includes(partialResetText));
      releaseStream!();
      const result = await run.done;
      const { frames, terminal } = parseProtocol(result.stdout);

      const resumed =
        status === 'failed'
          ? await jsonLines(['--resume', terminal.sessionId!, 'CHECK_RESET_CONTEXT'])
          : undefined;
      expect({
        code: result.code,
        status: terminal.status,
        reasonCode: terminal.reasonCode,
        streamedReply: frames
          .filter(frame => frame.type === 'item.delta')
          .map(frame => frame.delta)
          .join(''),
        reply: frames.filter(frame => frame.type === 'item.completed').map(frame => frame.content),
        resumedReply: resumed?.frames.find(frame => frame.type === 'item.completed')?.content,
        requests: streamResetRequests,
        toolStarts: frames.filter(frame => frame.type === 'tool.started').length,
        written: existsSync(join(cwd, 'interrupted.txt')),
      }).toEqual({
        code,
        status,
        reasonCode,
        streamedReply: visibleReply,
        reply: [visibleReply],
        resumedReply: status === 'failed' ? 'Recovered partial replies: 1' : undefined,
        requests: 2,
        toolStarts: 0,
        written: false,
      });
      const commits = savedPrintEvents().filter(
        event => event.turnId === terminal.turnId && event.payload.type === 'turn.committed'
      );
      expect(commits).toHaveLength(1);
      expect(JSON.parse(commits[0].payload.data.receipt)).toMatchObject({ terminal: status });
      if (resumed) expect(resumed.code).toBe(0);
    }
  );

  test.each([
    ['STREAM_RESET_FINAL', 0, 'completed', 1],
    ['STREAM_RESET_FINAL_SNAPSHOT', 0, 'completed', 1],
    ['STREAM_RESET_FINAL_WITH_TOOL', 1, 'failed', 2],
    ['STREAM_RESET_CONTENT_FILTER', 1, 'failed', 1],
    ['STREAM_ERROR_FINAL', 1, 'failed', 2],
  ] as const)(
    'handles a stream failure after a finish frame (%s)',
    async (prompt, code, status, requests) => {
      configure();
      const run = orion(['-p', '--output-format=jsonl', prompt]);
      const visibleEnd =
        prompt === 'STREAM_RESET_FINAL_SNAPSHOT' ? finishedResetSuffix : finishedResetText;
      await waitFor(() => Boolean(releaseStream) && run.stdout.includes(visibleEnd));
      releaseStream!();
      const result = await run.done;
      const { frames, terminal } = parseProtocol(result.stdout);
      const filtered = prompt === 'STREAM_RESET_CONTENT_FILTER';
      const commit = savedPrintEvents().find(
        event => event.turnId === terminal.turnId && event.payload.type === 'turn.committed'
      );
      expect({
        code: result.code,
        status: terminal.status,
        requests: streamResetRequests,
        committed: JSON.parse(commit.payload.data.receipt).terminal,
        replies: frames
          .filter(frame => frame.type === 'item.completed')
          .map(frame => frame.content),
      }).toEqual({
        code,
        status,
        requests,
        committed: status,
        replies: status === 'completed' || filtered ? [finishedResetText] : [],
      });
      if (filtered) expect(terminal.reasonCode).toBe('provider_content_filter');
      expect(frames.filter(frame => frame.type === 'tool.started')).toHaveLength(0);
      if (prompt === 'STREAM_RESET_FINAL_SNAPSHOT') {
        expect(
          frames.filter(frame => frame.type === 'item.delta').map(frame => frame.delta)
        ).toEqual([finishedResetPrefix, finishedResetSuffix]);
      }
      expect(existsSync(join(cwd, 'interrupted.txt'))).toBe(false);
    }
  );

  test.each([...finishedToolResetFixtures.keys()])(
    'dispatches only a complete batch after a TCP reset at tool finish (%s)',
    async prompt => {
      configure();
      const run = orion(['-p', '--output-format=jsonl', prompt]);
      await waitFor(() => Boolean(releaseStream) && run.stdout.includes(finishedResetText));
      releaseStream!();
      const { code, stdout } = await run.done;
      const { frames, terminal } = parseProtocol(stdout);
      const valid = prompt === 'STREAM_RESET_TOOL_BATCH';
      const artifact = join(cwd, 'terminal-tool.txt');

      expect({
        code,
        status: terminal.status,
        reasonCode: terminal.reasonCode,
        requests: streamResetRequests,
        tools: frames.filter(frame => frame.type === 'tool.started').length,
        reply: frames.filter(frame => frame.type === 'item.completed').map(frame => frame.content),
        artifact: existsSync(artifact) ? readFileSync(artifact, 'utf8') : null,
      }).toEqual({
        code: valid ? 0 : 1,
        status: valid ? 'completed' : 'failed',
        reasonCode: valid ? 'completed' : 'provider_stream_incomplete',
        requests: 2,
        tools: valid ? 1 : 0,
        reply: valid
          ? [finishedResetText, 'Received the terminal tool receipt.']
          : [finishedResetText],
        artifact: valid ? 'saved' : null,
      });
    }
  );

  test.each([
    ['NAMED_SSE_ERROR_FLAT', 'failed', 'provider_auth_failed', 0, 1],
    ['NAMED_SSE_ERROR_MALFORMED', 'failed', 'provider_unknown_provider_error', 0, 2],
    ['NAMED_SSE_ERROR_WRAPPED', 'failed', 'provider_auth_failed', 0, 1],
    ['NAMED_SSE_ERROR_CONTROL', 'completed', 'completed', 1, 2],
  ])(
    'respects a provider SSE error after a tool stop (%s)',
    async (prompt, status, reasonCode, tools, requests) => {
      configure();
      const actual = await jsonLines([prompt]);
      expect({
        code: actual.code,
        status: actual.terminal.status,
        reasonCode: actual.terminal.reasonCode,
        calls: actual.frames.filter(frame => frame.type === 'tool.started').length,
        artifact: existsSync(join(cwd, 'terminal-tool.txt')),
      }).toEqual({
        code: status === 'completed' ? 0 : 1,
        status,
        reasonCode,
        calls: tools,
        artifact: tools > 0,
      });
      expect(namedSseRequests).toBe(requests);
    }
  );

  test('reports provider failure and signal cancellation once each', async () => {
    configure();
    const failure = await jsonLines(['PROVIDER_FAILURE']);
    expect(failure.code).toBe(1);
    expect(failure.terminal).toMatchObject({
      status: 'failed',
      exitCode: 1,
      reasonCode: 'provider_auth_failed',
      reasonMessage:
        'LLM provider error [auth_failed status=401]: Provider authentication failed. Check providers[].apiKey and its referenced environment variable.',
      metrics: { llmRequests: 1, toolCalls: 0 },
    });
    const run = orion(['-p', '--output-format=jsonl', 'CANCEL_PROVIDER']);
    await waitFor(() => cancelling);
    run.child.kill('SIGINT');
    const cancelled = await run.done;
    expect(cancelled.code).toBe(130);
    expect(parseProtocol(cancelled.stdout).terminal).toMatchObject({
      status: 'cancelled',
      exitCode: 130,
      reasonCode: 'cancelled',
      metrics: { llmRequests: 1, toolCalls: 0 },
    });
  });

  const posixSignals = process.platform === 'win32' ? describe.skip : describe;
  posixSignals('Print transport interruption', () => {
    test.each([
      ['text', 'SIGINT', 130],
      ['text', 'SIGTERM', 143],
      ['json', 'SIGINT', 130],
      ['json', 'SIGTERM', 143],
    ] as const)('commits a resumable %s cancellation on %s', async (format, signal, code) => {
      configure();
      const run = orion(['-p', `--output-format=${format}`, 'CANCEL_PROVIDER']);
      await waitFor(() => cancelling);
      expect(run.child.kill(signal)).toBe(true);
      const cancelled = await run.done;
      expect(cancelProviderRequests).toBe(1);

      const events = savedPrintEvents();
      const interrupted = events.filter(event => event.payload.type === 'turn.interrupted');
      const committed = events.filter(event => event.payload.type === 'turn.committed');
      expect({
        code: cancelled.code,
        signal: cancelled.signal,
        interrupted: interrupted.length,
        committed: committed.length,
      }).toEqual({ code, signal: null, interrupted: 1, committed: 1 });
      expect(committed[0].turnId).toBe(interrupted[0].turnId);
      expect(JSON.parse(committed[0].payload.data.receipt)).toMatchObject({
        terminal: 'interrupted',
      });

      const sessionId = interrupted[0].threadId;
      if (format === 'json') {
        expect(JSON.parse(cancelled.stdout)).toMatchObject({ sessionId });
      }
      const resumed = await jsonLines(['--resume', sessionId, 'Check after interruption']);
      expect(resumed.code).toBe(0);
      expect(resumed.terminal).toMatchObject({ sessionId, status: 'completed' });
      expect(resumed.terminal.turnId).not.toBe(interrupted[0].turnId);
    });

    test.each(['text', 'jsonl'])('commits cancellation when %s stdout closes', async format => {
      configure();
      writeWaitingProcessFixture();
      const run = orion(['-p', `--output-format=${format}`, 'PROCESS_OUTPUT_DISCONNECT']);
      await waitFor(() => Boolean(releaseStream));
      const pid = Number(readFileSync(join(cwd, 'fixture.pid'), 'utf8'));
      let toolStillRunning = true;
      try {
        const closed = once(run.child.stdout, 'close');
        run.child.stdout.destroy();
        await closed;
        releaseStream!();
        const result = await run.done;
        try {
          process.kill(pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          toolStillRunning = false;
        }
        const events = savedPrintEvents();
        const interrupted = events.filter(event => event.payload.type === 'turn.interrupted');
        const committed = events.filter(event => event.payload.type === 'turn.committed');
        expect({
          code: result.code,
          signal: result.signal,
          toolStillRunning,
          unhandledStreamError: result.stderr.includes('Unhandled'),
          interrupted: interrupted.length,
          committed: committed.length,
        }).toEqual({
          code: 1,
          signal: null,
          toolStillRunning: false,
          unhandledStreamError: false,
          interrupted: 1,
          committed: 1,
        });
        expect(committed[0].turnId).toBe(interrupted[0].turnId);
        expect(result.stderr).toContain('Orion could not deliver Print output.');
        const resumed = await jsonLines(['--resume', interrupted[0].threadId, 'PROCESS_RESUME']);
        expect(resumed.code).toBe(0);
        expect(resumed.frames).toContainEqual(
          expect.objectContaining({
            type: 'tool.finished',
            name: 'process_session',
            status: 'failed',
          })
        );
      } finally {
        if (toolStillRunning) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          }
        }
      }
    });

    test('preserves the completed turn when final JSON cannot be delivered', async () => {
      configure();
      const run = orion(['-p', '--output-format=json', 'STREAM_PROOF']);
      await waitFor(() => Boolean(releaseStream));
      const closed = once(run.child.stdout, 'close');
      run.child.stdout.destroy();
      await closed;
      releaseStream!();

      const result = await run.done;
      expect(result).toMatchObject({ code: 1, signal: null });
      expect(result.stderr).toContain('Orion could not deliver Print output.');
      expect(result.stderr).not.toContain('Unhandled');
      const events = savedPrintEvents();
      const committed = events.filter(event => event.payload.type === 'turn.committed');
      expect(committed).toHaveLength(1);
      expect(JSON.parse(committed[0].payload.data.receipt)).toMatchObject({
        terminal: 'completed',
      });
      expect(events.filter(event => event.payload.type === 'turn.interrupted')).toHaveLength(0);
    });

    test.each([
      ['text', 'SIGINT', 130],
      ['json', 'SIGTERM', 143],
    ] as const)('reaps the running tool in plain %s Print on %s', async (format, signal, code) => {
      configure();
      writeWaitingProcessFixture();
      const args = format === 'text' ? ['-p'] : ['-p', '--output-format=json'];
      const run = orion([...args, 'PROCESS_INTERRUPT']);
      await waitFor(() => cancelling);
      const pid = Number(readFileSync(join(cwd, 'fixture.pid'), 'utf8'));
      expect(run.child.kill(signal)).toBe(true);
      const result = await run.done;

      let toolStillRunning = true;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        toolStillRunning = false;
      }
      expect({
        code: result.code,
        signal: result.signal,
        toolStillRunning,
      }).toEqual({ code, signal: null, toolStillRunning: false });

      const events = savedPrintEvents();
      const interrupted = events.find(event => event.payload.type === 'turn.interrupted');
      expect(interrupted).toBeDefined();
      expect(events).toContainEqual(
        expect.objectContaining({
          turnId: interrupted.turnId,
          payload: expect.objectContaining({ type: 'turn.committed' }),
        })
      );
      const resumed = await jsonLines(['--resume', interrupted.threadId, 'PROCESS_RESUME']);
      expect(resumed.code).toBe(0);
      expect(resumed.frames).toContainEqual(
        expect.objectContaining({
          type: 'tool.finished',
          name: 'process_session',
          status: 'failed',
        })
      );
    });
  });

  test('reports required approval without executing a write', async () => {
    configure();
    // Exercise the product approval path without adding a user-facing permission setting.
    const preload = join(rootDir, 'ask-fixture.cjs');
    const packageRoot = resolve(entry, '../..');
    const compiled = join(packageRoot, 'dist', 'services', 'config.js');
    const useSource = entry.endsWith('.ts') || !existsSync(compiled);
    writeFileSync(
      preload,
      [
        ...(useSource ? ['require(' + JSON.stringify(register) + ');'] : []),
        'const settings = require(' +
          JSON.stringify(useSource ? join(packageRoot, 'src', 'services', 'config.ts') : compiled) +
          ');',
        'const load = settings.loadConfig;',
        'settings.loadConfig = (options) => load({ ...options, toolConfirmation: "ask" });',
      ].join('\n')
    );
    const result = await jsonLines(['NEEDS_APPROVAL'], preload);
    expect(result.terminal).toMatchObject({ status: 'approval_required', exitCode: 3 });
    expect(result.code).toBe(3);
    expect(result.frames).toContainEqual(
      expect.objectContaining({ type: 'approval.requested', name: 'write_file' })
    );
    expect(existsSync(join(cwd, 'note.txt'))).toBe(false);
  });

  test('does not run a prompt when the requested session is invalid or missing', async () => {
    configure();
    const bad = await jsonLines(['--resume', 'not-a-session', 'ADD_NOTE']);
    expect(bad.terminal).toMatchObject({ status: 'failed', reasonCode: 'invalid_session_id' });
    const missing = await jsonLines([
      '--resume',
      '12345678-1234-4321-8321-123456789abc',
      'ADD_NOTE',
    ]);
    expect(missing.terminal).toMatchObject({ status: 'failed', reasonCode: 'resume_failed' });
    expect(existsSync(join(cwd, 'note.txt'))).toBe(false);
  });

  async function guidedInit(
    action: 'cancel' | 'check' | 'accept',
    variable = 'ORION_FIXTURE_CREDENTIAL'
  ) {
    const runner = start(python!, [
      '-c',
      setupDriver,
      join(root, 'scripts', 'smoke', 'terminal-ui-pty-smoke.py'),
      baseUrl,
      variable,
      action,
      process.execPath,
      ...runtimeFlags,
      entry,
      'init',
    ]);
    runner.child.stdin.end();
    return runner.done;
  }

  const posixTest = process.platform === 'win32' || !python ? test.skip : test;
  posixTest(
    'cancels and rejects missing or invalid credentials without creating YAML',
    async () => {
      const cancelled = await guidedInit('cancel');
      expect(cancelled.stdout + cancelled.stderr).toContain('Setup cancelled');
      expect(cancelled.code).toBe(130);
      expect(existsSync(join(configDir, 'orion.yaml'))).toBe(false);
      delete env.ORION_FIXTURE_CREDENTIAL;
      const missing = await guidedInit('check');
      expect(missing.stdout + missing.stderr).toContain(
        'Missing environment variable ORION_FIXTURE_CREDENTIAL'
      );
      expect(missing.code).toBe(1);
      expect(setupRequests).toHaveLength(0);
      env.ORION_FIXTURE_CREDENTIAL = secret;
      const rejected = await guidedInit('check');
      expect(rejected.stdout + rejected.stderr).toContain('Connection test failed (HTTP 401)');
      expect(rejected.stdout + rejected.stderr).not.toContain(secret);
      expect(rejected.code).toBe(1);
      expect(existsSync(join(configDir, 'orion.yaml'))).toBe(false);
      expect(setupRequests).toHaveLength(1);
    }
  );

  posixTest(
    'creates one minimal profile, checks the real endpoint once, and runs a task',
    async () => {
      const setup = await guidedInit('check');
      expect(setup.stdout + setup.stderr).toContain('Configuration saved');
      expect(setup.code).toBe(0);
      expect(setupRequests).toEqual([
        { model: 'fixture', authorization: 'Bearer ' + validCredential },
      ]);
      const path = join(configDir, 'orion.yaml');
      const bytes = readFileSync(path, 'utf8');
      expect(bytes).toContain('$ORION_FIXTURE_CREDENTIAL');
      expect(bytes).not.toContain(validCredential);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const again = await orion(['init']).done;
      expect(again.code).toBe(1);
      expect(again.stderr).toContain('Configuration already exists');
      expect(readFileSync(path, 'utf8')).toBe(bytes);
      writeFileSync(
        join(cwd, 'package.json'),
        JSON.stringify({ scripts: { test: 'node verify.cjs' } })
      );
      writeFileSync(
        join(cwd, 'verify.cjs'),
        "const fs = require('node:fs');\n" +
          "if (fs.readFileSync('note.txt', 'utf8') !== 'Verified note\\n') process.exit(1);\n" +
          "fs.appendFileSync('verification.log', 'passed\\n');\n"
      );
      const run = await jsonLines(['SETUP_TASK']);
      expect(run.code).toBe(0);
      expect(readFileSync(join(cwd, 'note.txt'), 'utf8')).toBe('Verified note\n');
      expect(readFileSync(join(cwd, 'verification.log'), 'utf8')).toBe('passed\n');
      const resumed = await jsonLines(['--resume', run.terminal.sessionId!, 'CONTINUE_NOTE']);
      expect(resumed.code).toBe(0);
      expect(resumeSawTool).toBe(true);
      expect(readFileSync(join(cwd, 'verification.log'), 'utf8')).toBe('passed\n');
    }
  );

  posixTest('saves a validated profile without contacting the provider when declined', async () => {
    const setup = await guidedInit('accept');
    expect(setup.stdout + setup.stderr).toContain('Configuration saved');
    expect(setup.code).toBe(0);
    expect(existsSync(join(configDir, 'orion.yaml'))).toBe(true);
    expect(setupRequests).toHaveLength(0);
  });

  posixTest('preserves a profile created while the provider check is in flight', async () => {
    const configPath = join(configDir, 'orion.yaml');
    const content = '# Hand-written profile\n';
    setupResponse = () => {
      mkdirSync(configDir);
      writeFileSync(configPath, content);
    };
    const setup = await guidedInit('check');
    expect(setup.stdout + setup.stderr).toContain('Configuration already exists');
    expect(setup.code).toBe(1);
    expect(readFileSync(configPath, 'utf8')).toBe(content);
  });

  test('reads the failing tail of a lagged interactive process via Print JSONL', async () => {
    configure();
    writeFileSync(
      join(cwd, 'lag-fixture.cjs'),
      `
      const { existsSync, writeFileSync } = require('node:fs');
      const release = setInterval(() => {
        if (!existsSync('release-lagged-output')) return;
        clearInterval(release);
        process.stdout.write('LAG_START\\n' + '🎉'.repeat(4_000), () => {
          process.stderr.write('LAG_TAIL_FAILURE\\n', () => {
            writeFileSync('lag-fixture.pid', String(process.pid));
            process.exitCode = 7;
          });
        });
      }, 10);
      `
    );
    const run = await jsonLines(['LAGGED_PROCESS_OUTPUT']);
    expect(run.code).toBe(0);
    expect(run.frames).toContainEqual(
      expect.objectContaining({ type: 'item.completed', content: 'Saw the failing tail' })
    );
    expect(run.frames).toContainEqual(
      expect.objectContaining({
        type: 'tool.finished',
        name: 'process_session',
        processId: priorProcessId,
        processStatus: 'exited',
        outputTruncated: true,
        exitCode: 7,
      })
    );
  });

  test.each(['1024', 'default'])(
    'reads a one-shot failure tail with the %s budget',
    async budget => {
      configure();
      writeFileSync(
        join(cwd, 'oneshot-fixture.cjs'),
        `
      process.stdout.write('ONE_SHOT_HEADER\\n' + '测试🎉'.repeat(8_000) + '\\nONE_SHOT_ASSERTION_FAILURE\\n');
      process.stderr.write('ONE_SHOT_DIAGNOSTIC\\n');
      process.exitCode = 7;
      `
      );
      const run = await jsonLines([`ONESHOT_OUTPUT_TAIL ${budget}`]);
      expect(run.code).toBe(0);
      expect(run.frames).toContainEqual(
        expect.objectContaining({ type: 'item.completed', content: 'One-shot diagnosis received' })
      );
      expect(run.frames).toContainEqual(
        expect.objectContaining({ type: 'tool.finished', name: 'exec_command', status: 'failed' })
      );
    }
  );
});

const setupDriver = [
  'import os, pty, runpy, subprocess, sys, time',
  'sys.path.insert(0, os.path.dirname(sys.argv[1]))',
  'helpers = runpy.run_path(sys.argv[1])',
  'url, variable, action, *command = sys.argv[2:]',
  'master, slave = pty.openpty()',
  'helpers["set_window_size"](slave, 26, 112)',
  'child = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)',
  'os.close(slave)',
  'output = []',
  'try:',
  '    helpers["wait_for"](master, output, "OpenAI-compatible provider URL")',
  '    if action == "cancel":',
  '        os.write(master, b"\\x03")',
  '    else:',
  '        os.write(master, url.encode() + b"\\r")',
  '        helpers["wait_for"](master, output, "Model ID")',
  '        os.write(master, b"fixture\\r")',
  '        helpers["wait_for"](master, output, "API key environment variable name")',
  '        os.write(master, variable.encode() + b"\\r")',
  '        if os.environ.get(variable):',
  '            helpers["wait_for"](master, output, "Test the connection")',
  '            os.write(master, b"y\\r" if action == "check" else b"\\r")',
  '    deadline = time.monotonic() + 16',
  '    while child.poll() is None:',
  '        output.append(helpers["read_available"](master, timeout=0.05))',
  '        if time.monotonic() > deadline:',
  '            raise TimeoutError("Orion setup did not exit")',
  '    sys.exit(child.returncode)',
  'finally:',
  '    output.append(helpers["read_available"](master))',
  '    print(helpers["strip_ansi"](b"".join(output).decode(errors="replace")))',
  '    helpers["stop_process"](child, master)',
].join('\n');

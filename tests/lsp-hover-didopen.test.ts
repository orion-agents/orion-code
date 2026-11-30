/** #281: document snapshots must be synchronized before semantic queries. */
import { execFile } from 'child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { promisify } from 'util';
import {
  LspClient,
  lspGetDefinitionTool,
  lspGetReferencesTool,
  lspGetHoverTool,
  lspGetDiagnosticsTool,
} from '../src/tools/lsp';

type ClientTransport = {
  sendNotification: (method: string, params: unknown) => void;
  sendRequest: (method: string, params: unknown) => Promise<unknown>;
};

describe('#281 — document synchronisation before semantic queries', () => {
  afterEach(() => jest.restoreAllMocks());
  test('announces didOpen exactly once per URI with the on-disk text', () => {
    const client = new LspClient('typescript', '/tmp');
    const send = jest
      .spyOn(client as unknown as { sendNotification: () => void }, 'sendNotification')
      .mockImplementation(() => {});

    client.openDocument('file:///tmp/example.ts', 'typescript', 'const greeting = "hello";\n');
    client.openDocument('file:///tmp/example.ts', 'typescript', 'const greeting = "hello";\n');
    client.openDocument('file:///tmp/other.ts', 'typescript', 'export {};\n');

    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(1, 'textDocument/didOpen', {
      textDocument: {
        uri: 'file:///tmp/example.ts',
        languageId: 'typescript',
        version: 1,
        text: 'const greeting = "hello";\n',
      },
    });
  });

  test('synchronizes subsequent edits with increasing versions instead of a second didOpen', () => {
    const client = new LspClient('typescript', '/tmp');
    const send = jest
      .spyOn(client as unknown as ClientTransport, 'sendNotification')
      .mockImplementation(() => {});
    const uri = 'file:///tmp/example.ts';
    client.openDocument(uri, 'typescript', 'const greeting = "hello";\n');
    client.openDocument(uri, 'typescript', 'const greeting = 42;\n');
    client.openDocument(uri, 'typescript', 'const greeting = 42;\n');
    client.openDocument(uri, 'typescript', 'const greeting = true;\n');

    expect(send.mock.calls.map(([method]) => method)).toEqual([
      'textDocument/didOpen',
      'textDocument/didChange',
      'textDocument/didChange',
    ]);
    expect(send).toHaveBeenNthCalledWith(2, 'textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: 'const greeting = 42;\n' }],
    });
    expect(send).toHaveBeenNthCalledWith(3, 'textDocument/didChange', {
      textDocument: { uri, version: 3 },
      contentChanges: [{ text: 'const greeting = true;\n' }],
    });
  });

  test('clears synchronized snapshots when the client is disposed', () => {
    const client = new LspClient('typescript', '/tmp');
    const send = jest
      .spyOn(client as unknown as ClientTransport, 'sendNotification')
      .mockImplementation(() => {});
    client.openDocument('file:///tmp/a.ts', 'typescript', 'export {};');
    client.dispose();
    client.openDocument('file:///tmp/a.ts', 'typescript', 'export {};');
    expect(send.mock.calls.map(([method]) => method)).toEqual([
      'textDocument/didOpen',
      'textDocument/didOpen',
    ]);
  });

  test('decodes byte-framed Unicode responses across arbitrary chunk boundaries', async () => {
    const client = new LspClient('typescript', '/tmp');
    const transport = client as unknown as ClientTransport & { handleData: (data: Buffer) => void };
    const result = client.getHover('file:///tmp/a.ts', { line: 0, character: 0 });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 0, result: { contents: '中文说明 🌟' } });
    const frame = Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    for (let index = 0; index < frame.length; index++)
      transport.handleData(frame.subarray(index, index + 1));
    await expect(result).resolves.toEqual({ contents: '中文说明 🌟' });
  });

  describe('production tool wrappers', () => {
    let root: string;
    let start: jest.SpyInstance;
    let send: jest.SpyInstance;
    let request: jest.SpyInstance;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'orion-lsp-sync-'));
      start = jest.spyOn(LspClient.prototype, 'start').mockResolvedValue(undefined);
      send = jest
        .spyOn(LspClient.prototype as unknown as ClientTransport, 'sendNotification')
        .mockImplementation(() => {});
      request = jest
        .spyOn(LspClient.prototype as unknown as ClientTransport, 'sendRequest')
        .mockResolvedValue(null);
    });

    afterEach(() => {
      jest.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    });

    test.each([
      [lspGetDefinitionTool, 'textDocument/definition'],
      [lspGetReferencesTool, 'textDocument/references'],
      [lspGetHoverTool, 'textDocument/hover'],
      [lspGetDiagnosticsTool, 'textDocument/diagnostic'],
    ])(
      '%s synchronizes on-disk content before every query with a valid encoded URI',
      async (tool, method) => {
        const name = '中文 #question.ts';
        const file = join(root, name);
        const text = 'const greeting = "hello";\ngreeting;\n';
        writeFileSync(file, text);
        const context = { cwd: root, config: { name: 'test', mode: 'test' } };
        const args = { file_path: name, line: 2, character: 1 };
        const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 14 } };
        if (method === 'textDocument/definition') {
          request.mockResolvedValue([
            { targetUri: pathToFileURL(file).href, targetSelectionRange: range },
          ]);
        } else if (method === 'textDocument/references') {
          request.mockResolvedValue([{ uri: pathToFileURL(file).href, range }]);
        }
        const first = await tool.execute(args, context);
        expect(first.success).toBe(true);
        if (method === 'textDocument/definition' || method === 'textDocument/references') {
          expect(first.output).toBe(`${file}:1:7`);
        }
        expect(send).toHaveBeenCalledWith('textDocument/didOpen', {
          textDocument: {
            uri: pathToFileURL(file).href,
            languageId: 'typescript',
            version: 1,
            text,
          },
        });
        expect(request).toHaveBeenCalledWith(
          method,
          expect.objectContaining({
            textDocument: { uri: pathToFileURL(file).href },
          })
        );
        expect(send.mock.invocationCallOrder[0]).toBeLessThan(request.mock.invocationCallOrder[0]);

        writeFileSync(file, 'const greeting = 42;\ngreeting;\n');
        expect((await tool.execute(args, context)).success).toBe(true);
        expect(start).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenLastCalledWith('textDocument/didChange', {
          textDocument: { uri: pathToFileURL(file).href, version: 2 },
          contentChanges: [{ text: 'const greeting = 42;\ngreeting;\n' }],
        });
      }
    );
  });

  // Opt in with an isolated external server installation; no dev dependency or
  // network request is needed by the ordinary test suite.
  const realServerBin = process.env.ORION_TEST_LSP_BIN_DIR;
  (realServerBin ? test : test.skip)(
    'real TypeScript server reads first and edited hover snapshots',
    async () => {
      const script = `
      const assert = require('assert/strict');
      const fs = require('fs');
      const path = require('path');
      const cp = require('child_process');
      const os = require('os');
      const children = [];
      const spawn = cp.spawn;
      cp.spawn = (...args) => { const child = spawn(...args); children.push(child); return child; };
      require('ts-node/register/transpile-only');
      const { lspGetHoverTool, lspGetDefinitionTool } = require('./src/tools/lsp');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-real-lsp-'));
      async function main() {
        try {
          fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(root, 'node_modules'), 'dir');
          const file = path.join(root, '中文 #hover.ts');
          const context = { cwd: root, config: { name: 'fixture', mode: 'test' } };
          const args = { file_path: file, line: 3, character: 3 };
          fs.writeFileSync(file, '/** 中文问候 */\\nconst greeting = "hello";\\ngreeting;\\n');
          const first = await lspGetHoverTool.execute(args, context);
          assert.equal(first.success, true, first.error);
          assert.ok(first.output.includes('const greeting: "hello"'), first.output);
          assert.ok(first.output.includes('中文问候'), first.output);
          fs.writeFileSync(file, '/** 中文数字 */\\nconst greeting = 42;\\ngreeting;\\n');
          const edited = await lspGetHoverTool.execute(args, context);
          assert.equal(edited.success, true, edited.error);
          assert.ok(edited.output.includes('const greeting: 42'), edited.output);
          assert.ok(edited.output.includes('中文数字'), edited.output);
          assert.ok(!edited.output.includes('hello'), edited.output);
          const definition = await lspGetDefinitionTool.execute(args, context);
          assert.equal(definition.success, true, definition.error);
          assert.ok(definition.output.includes(file + ':2:'), definition.output);
          console.log(JSON.stringify({ first, edited, definition }));
        } finally {
          cp.spawn = spawn;
          for (const child of children) child.kill();
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
      main().catch(error => { console.error(error); process.exitCode = 1; });
    `;
      const result = await promisify(execFile)(process.execPath, ['-e', script], {
        cwd: resolve(__dirname, '..'),
        env: { ...process.env, PATH: `${realServerBin}${delimiter}${process.env.PATH ?? ''}` },
        timeout: 25000,
      });
      const receipt = JSON.parse(result.stdout.trim());
      expect(receipt.first.output).toContain('const greeting: "hello"');
      expect(receipt.edited.output).toContain('const greeting: 42');
    },
    30000
  );
});

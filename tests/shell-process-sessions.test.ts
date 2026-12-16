import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext, ToolResult } from '../src/framework/tool';
import { TurnShellProcesses } from '../src/runtime/shell-process-sessions';
import { coreTool as execCommand } from '../src/tools/core/exec-command';
import { coreTool as processSession } from '../src/tools/core/process-session';

describe('turn-owned shell processes', () => {
  let directory: string;
  let turn: TurnShellProcesses;
  let controller: AbortController;
  let context: ToolContext;
  let oldConfigDir: string | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'orion-process-session-'));
    oldConfigDir = process.env.ORION_CODE_CONFIG_DIR;
    process.env.ORION_CODE_CONFIG_DIR = join(directory, 'profile');
    controller = new AbortController();
    turn = new TurnShellProcesses(controller.signal);
    context = {
      cwd: directory,
      config: { name: 'orion-code', mode: 'build' },
      shellProcesses: turn,
    };
  });

  afterEach(async () => {
    await turn.close();
    rmSync(directory, { recursive: true, force: true });
    if (oldConfigDir === undefined) delete process.env.ORION_CODE_CONFIG_DIR;
    else process.env.ORION_CODE_CONFIG_DIR = oldConfigDir;
  });

  function start(script: string, args: Record<string, unknown> = {}) {
    writeFileSync(join(directory, 'fixture.cjs'), script);
    return execCommand.execute(
      {
        command: `exec '${process.execPath}' fixture.cjs`,
        interactive: true,
        yieldMs: 1_000,
        ...args,
      },
      context
    );
  }

  function operate(processId: unknown, action: string, args: Record<string, unknown> = {}) {
    return processSession.execute({ processId, action, yieldMs: 1_000, ...args }, context);
  }

  async function drain(processId: unknown, initial: ToolResult) {
    let result = initial;
    let output = result.output;
    for (let attempt = 0; attempt < 4 && result.metadata?.processStatus === 'running'; attempt++) {
      result = await operate(processId, 'poll');
      output += result.output;
    }
    return { ...result, output };
  }

  test('keeps stdin open across reads and consumes a terminal receipt once', async () => {
    const result = await start(`
      process.stdout.write('READY\\n');
      process.stdin.once('data', input => {
        process.stdout.write(JSON.stringify(input.toString()) + '\\n');
        setTimeout(() => { process.stderr.write('FIRST\\n'); }, 50);
        setTimeout(() => { process.stdout.write('LAST\\n'); process.exitCode = 7; }, 100);
        process.stdin.destroy();
      });
    `);
    expect(result).toMatchObject({
      success: true,
      output: 'READY\n',
      metadata: { processStatus: 'running' },
    });
    expect(result.metadata?.exitCode).toBeUndefined();
    const id = result.metadata?.processId;
    const written = await operate(id, 'write', { input: 'ping' });
    expect(written.output).toBe('"ping"\n');
    expect(written.metadata?.inputQueued).toBe(true);
    const terminal = await drain(id, await operate(id, 'poll'));
    expect(terminal).toMatchObject({
      success: false,
      metadata: { processStatus: 'exited', exitCode: 7 },
    });
    expect(terminal.output).toContain('[stderr]\nFIRST\n');
    expect(terminal.output).toContain('LAST\n');
    expect(terminal.output).not.toContain('READY');
    expect(await operate(id, 'poll')).toMatchObject({
      success: false,
      error: expect.stringContaining('expired'),
    });
  });

  test('write after exit leaves the last output available to poll', async () => {
    const result = await start(`process.stdout.write('LAST\\n');`, { yieldMs: 0 });
    const id = result.metadata?.processId;
    await new Promise(done => setTimeout(done, 250));
    expect(await operate(id, 'write', { input: 'late' })).toMatchObject({
      success: false,
      error: expect.stringContaining('Poll to read its final output'),
    });
    expect(await operate(id, 'poll')).toMatchObject({
      success: true,
      output: 'LAST\n',
      metadata: { exitCode: 0 },
    });
  });

  test.each(['last chunk', 'empty chunk'])('delivers EOF after the %s', async scenario => {
    const started = await start(`
      let input = '';
      process.stdout.write('READY\\n');
      process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk; });
      process.stdin.on('end', () => { process.stdout.write(input); process.exitCode = 7; });
    `);
    expect(started.output).toBe('READY\n');
    const id = started.metadata?.processId;
    const finalInput = scenario === 'last chunk' ? 'apple\n' : '';
    const initialInput = finalInput ? 'pear\n' : 'pear\napple\n';
    expect(await operate(id, 'write', { input: initialInput, yieldMs: 50 })).toMatchObject({
      success: true,
      output: '',
      metadata: { processStatus: 'running' },
    });
    const terminal = await drain(
      id,
      await operate(id, 'write', { input: finalInput, eof: true, yieldMs: 150 })
    );
    expect(terminal).toMatchObject({
      success: false,
      output: 'pear\napple\n',
      metadata: { processStatus: 'exited', exitCode: 7 },
    });
  });

  test('validates EOF before a process operation', () => {
    expect(
      processSession.validateInput?.({
        processId: 'fixture',
        action: 'write',
        input: '',
        eof: 'true',
      })
    ).toMatch(/eof.*boolean/u);
    expect(
      processSession.validateInput?.({ processId: 'fixture', action: 'poll', eof: true })
    ).toMatch(/eof.*write/u);
  });

  test('rejects a foreign handle, then cancels a live process and reaps it', async () => {
    const result = await start(`
      process.on('SIGTERM', () => {});
      process.stdout.write(String(process.pid));
      process.stdin.resume();
    `);
    const pid = Number(result.output);
    const id = result.metadata?.processId;
    const otherTurn = new TurnShellProcesses();
    try {
      expect(
        await processSession.execute(
          { processId: id, action: 'cancel' },
          {
            ...context,
            shellProcesses: otherTurn,
          }
        )
      ).toMatchObject({ success: false, error: expect.stringContaining('expired') });
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      await otherTurn.close();
    }
    expect(await operate(id, 'cancel')).toMatchObject({
      success: true,
      metadata: { processStatus: 'cancelled', signal: 'SIGKILL' },
    });
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
  });

  test('reports timeouts and caps the UTF-8 output delivered per read', async () => {
    const result = await start(
      `process.stdout.write('🎉'.repeat(1_000)); process.stdin.resume();`,
      {
        timeout: 500,
        maxOutput: 1025,
      }
    );
    const excerpts = result.output.split('\n...[process output truncated]...\n');
    expect(excerpts).toHaveLength(2);
    expect(excerpts.every(excerpt => /^(?:🎉)+$/u.test(excerpt))).toBe(true);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(1025);
    expect(result.metadata?.outputTruncated).toBe(true);
    expect(await operate(result.metadata?.processId, 'poll')).toMatchObject({
      success: false,
      output: '',
      error: expect.stringContaining('timed out'),
      metadata: { processStatus: 'timed_out' },
    });
  });

  test('reaps active children on turn abort and rejects the expired handle', async () => {
    const result = await start(
      `process.stdout.write(String(process.pid)); process.stdin.resume();`
    );
    const pid = Number(result.output);
    expect(() => process.kill(pid, 0)).not.toThrow();
    controller.abort();
    await turn.close();
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
    expect(await operate(result.metadata?.processId, 'poll')).toMatchObject({ success: false });
  });

  test('reports a launch failure without inventing an exit code', async () => {
    const result = await turn.start({
      file: join(directory, 'missing-command'),
      args: [],
      cwd: directory,
      projectRoot: directory,
      backend: 'none',
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      yieldMs: 0,
    });
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining('ENOENT'),
      metadata: { processStatus: 'failed' },
    });
    expect(result.metadata?.exitCode).toBeUndefined();
  });

  test('the default one-shot command still reads EOF with no retained handle', async () => {
    expect(
      await start(
        `
      process.stdin.resume();
      process.stdin.on('end', () => process.stdout.write('EOF'));
    `,
        { interactive: false, yieldMs: undefined }
      )
    ).toMatchObject({ success: true, output: 'EOF' });
  });
});

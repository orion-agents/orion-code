import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { coreTool as readFileTool } from '../src/tools/core/read-file';

const MAX_BYTES = 51_200;

describe('read_file byte-limited pagination', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orion-readfile-pages-'));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function read(args: { offset?: number; maxLines?: number } = {}) {
    return readFileTool.execute(
      { path: 'fixture.txt', ...args },
      { cwd: dir, config: { name: 'orion-code-test', mode: 'test' } }
    );
  }

  it('stops on a complete UTF-8 line and resumes at the next unread line', async () => {
    const lines = Array.from({ length: 100 }, (_, index) => `${index + 1}|${'漢'.repeat(200)}`);
    const source = lines.join('\n');
    writeFileSync(join(dir, 'fixture.txt'), source);

    const first = await read({ maxLines: 100 });
    const expected = lines.slice(0, 84).join('\n');
    expect(first).toMatchObject({
      success: true,
      output: expected + '\n\n[... truncated, 16 more lines; showing lines 1-84 of 100]',
    });
    expect(Buffer.byteLength(expected)).toBeLessThanOrEqual(MAX_BYTES);
    expect(Buffer.byteLength(expected + '\n' + lines[84])).toBeGreaterThan(MAX_BYTES);

    const second = await read({ offset: 85 });
    expect(second).toMatchObject({ success: true, output: lines.slice(84).join('\n') });
    expect(expected + '\n' + second.output).toBe(source);
  });

  it('preserves UTF-8 when showing a partial oversized line and can read the following line', async () => {
    writeFileSync(join(dir, 'fixture.txt'), 'X' + '😀'.repeat(26_000) + '\nfollowing line');

    const first = await read();
    expect(first).toMatchObject({
      success: true,
      output:
        'X' +
        '😀'.repeat(12_799) +
        '\n\n[... truncated at 51197B of 104001B]' +
        '\n\n[... truncated, 1 more lines; showing lines 1-1 of 2]',
    });
    expect(await read({ offset: 2 })).toMatchObject({ success: true, output: 'following line' });
  });

  it('retains line-count pagination and CRLF text when the byte budget is sufficient', async () => {
    writeFileSync(join(dir, 'fixture.txt'), 'first\r\n\r\nlast');
    expect(await read({ maxLines: 2 })).toMatchObject({
      success: true,
      output: 'first\r\n\r\n\n[... truncated, 1 more lines; showing lines 1-2 of 3]',
    });
    expect(await read({ offset: 3 })).toMatchObject({ success: true, output: 'last' });
  });
});

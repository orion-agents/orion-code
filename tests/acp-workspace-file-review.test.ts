import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from '../src/framework/tool';
import { coreTool as editFile } from '../src/tools/core/edit-file';
import { coreTool as writeFile } from '../src/tools/core/write-file';

describe('opt-in workspace file review', () => {
  let project: string;
  const review = jest.fn();
  let context: ToolContext;

  beforeEach(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), 'orion-acp-review-')));
    review.mockReset();
    context = {
      cwd: project,
      config: { name: 'test', mode: 'build' },
      reviewWorkspaceWrite: review,
    };
  });

  afterEach(() => rmSync(project, { recursive: true, force: true }));

  test('an edit returns its ordinary receipt and reports the exact text only to the observer', async () => {
    const file = join(project, 'project.txt');
    writeFileSync(file, '\ufeffuntouched\r\nbefore\r\n');
    const result = await editFile.execute(
      { path: 'project.txt', old_string: 'before', new_string: 'after' },
      context
    );

    expect(result).toMatchObject({
      success: true,
      metadata: { workspaceWritePath: 'project.txt' },
    });
    expect(JSON.stringify(result)).not.toContain('untouched');
    expect(review).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledWith({
      path: file,
      oldText: '\ufeffuntouched\r\nbefore\r\n',
      newText: '\ufeffuntouched\r\nafter\r\n',
    });
    expect(readFileSync(file, 'utf8')).toBe('\ufeffuntouched\r\nafter\r\n');
  });

  test.each([
    ['.env.local', 'existing', 'replace', 'sensitive'],
    ['public.txt', 'api_key=demo-token-value', 'replace', 'sensitive'],
    ['public.txt', 'existing', 'api_key=demo-token-value', 'sensitive'],
    ['public.txt', 'x'.repeat(64 * 1024 + 1), 'replace', 'too_large'],
    ['public.txt', Buffer.from([0xff, 0x81]), 'replace', 'not_text'],
  ])('writes %s normally when its preview is unavailable', async (path, previous, next, reason) => {
    const file = join(project, path);
    writeFileSync(file, previous);
    await expect(writeFile.execute({ path, content: next }, context)).resolves.toMatchObject({
      success: true,
    });
    expect(readFileSync(file, 'utf8')).toBe(next);
    expect(review).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledWith({ unavailable: reason });
  });

  test('only real changes publish evidence', async () => {
    writeFileSync(join(project, 'project.txt'), 'before');
    const edit = { path: 'project.txt', old_string: 'before', new_string: 'after' };
    await editFile.execute({ ...edit, preview: true }, context);
    await editFile.execute({ ...edit, old_string: 'missing' }, context);
    await writeFile.execute({ path: 'project.txt', content: 'before' }, context);
    expect(review).not.toHaveBeenCalled();
    expect(readFileSync(join(project, 'project.txt'), 'utf8')).toBe('before');
  });
});

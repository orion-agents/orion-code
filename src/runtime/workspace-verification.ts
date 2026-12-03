import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

const ignoredDirectories = new Set([
  '.git',
  'node_modules',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
]);

/**
 * Observe file identities at verification boundaries without reading file contents.
 * Git supplies the tracked and nonignored file scope, plus the staged object
 * and HEAD identities used by diff checks. Other projects use the filesystem walk.
 */
export function captureVerificationWorkspace(
  workspace: string,
  runtimeDirectories: readonly string[]
): string | null {
  try {
    const root = realpathSync(workspace);
    const excluded = new Set(
      runtimeDirectories
        .map(path => relative(workspace, path))
        .filter(path => path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path))
        .map(path => path.split(sep).join('/'))
    );
    const gitScope = listGitScope(root);
    const digest = createHash('sha256').update('workspace-verification-v2\0' + root + '\0');

    const visit = (
      directory: string,
      prefix: string,
      scope: ReturnType<typeof listGitScope>,
      scopeOffset = 0
    ): void => {
      if (scope) {
        digest.update('git\0' + prefix + '\0');
        digest.update(scope.head + '\0');
        digest.update(scope.indexDigest + '\0');
      }
      const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0
      );
      for (const entry of entries) {
        const path = prefix + entry.name;
        if (excluded.has(path) || ignoredDirectories.has(entry.name)) continue;
        const scopedPath = path.slice(scopeOffset);
        if (scope && !scope.files.has(scopedPath) && !scope.ancestors.has(scopedPath)) continue;
        const absolute = join(directory, entry.name);
        const stats = lstatSync(absolute, { bigint: true });
        if (stats.isDirectory()) {
          // A gitlink lists the directory itself only. Inspect its worktree
          // against its own ignore rules rather than hashing the gitlink alone.
          if (scope?.files.has(scopedPath) && !scope.ancestors.has(scopedPath)) {
            const nested = existsSync(join(absolute, '.git')) ? listGitScope(absolute) : undefined;
            visit(absolute, path + '/', nested, path.length + 1);
          } else {
            visit(absolute, path + '/', scope, scopeOffset);
          }
          continue;
        }
        digest.update(
          [path, stats.dev, stats.ino, stats.mode, stats.size, stats.mtimeNs, stats.ctimeNs].join(
            '\0'
          ) + '\0'
        );
      }
    };
    visit(root, '', gitScope);
    return digest.digest('hex');
  } catch {
    // An incomplete observation must not keep a previous check current.
    return null;
  }
}

interface GitScope {
  readonly files: ReadonlySet<string>;
  readonly ancestors: ReadonlySet<string>;
  readonly head: string;
  readonly indexDigest: string;
}

function listGitScope(root: string): GitScope | undefined {
  let search = root;
  while (!existsSync(join(search, '.git'))) {
    const parent = dirname(search);
    if (parent === search) return undefined;
    search = parent;
  }
  const options = { cwd: root, timeout: 2_000, maxBuffer: 8 * 1024 * 1024 };
  const listed = spawnSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'],
    options
  );
  const staged = spawnSync('git', ['ls-files', '--stage', '-z', '--', '.'], options);
  const head = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], options);
  if (listed.status !== 0 || staged.status !== 0 || (head.status !== 0 && head.status !== 1)) {
    throw new Error('Git verification scope could not be observed.');
  }
  const files = new Set(listed.stdout.toString('utf8').split('\0').filter(Boolean));
  const ancestors = new Set<string>();
  for (const path of files) {
    for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
      ancestors.add(path.slice(0, slash));
    }
  }
  return {
    files,
    ancestors,
    head: head.stdout.toString('utf8').trim(),
    indexDigest: createHash('sha256').update(staged.stdout).digest('hex'),
  };
}

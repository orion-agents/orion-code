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
 * Git supplies the tracked and nonignored file scope when available. Other projects
 * use the same filesystem walk without a Git filter.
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
    const digest = createHash('sha256').update('workspace-verification-v1\0' + root + '\0');

    const visit = (
      directory: string,
      prefix: string,
      scope: ReturnType<typeof listGitScope>,
      scopeOffset = 0
    ): void => {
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
            visit(absolute, path + '/', listGitScope(absolute), path.length + 1);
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

function listGitScope(
  root: string
): { readonly files: ReadonlySet<string>; readonly ancestors: ReadonlySet<string> } | undefined {
  let search = root;
  while (!existsSync(join(search, '.git'))) {
    const parent = dirname(search);
    if (parent === search) return undefined;
    search = parent;
  }
  const listed = spawnSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'],
    { cwd: root, encoding: 'utf8', timeout: 2_000, maxBuffer: 8 * 1024 * 1024 }
  );
  if (listed.status !== 0) return undefined;
  const files = new Set(listed.stdout.split('\0').filter(Boolean));
  const ancestors = new Set<string>();
  for (const path of files) {
    for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
      ancestors.add(path.slice(0, slash));
    }
  }
  return { files, ancestors };
}

import { DEFAULT_READ_FILE_MAX_LINES } from '../core-tools/descriptors';
import { RSI_CATEGORIES, type RsiCategory } from './contracts';

export interface RsiEvaluationTask {
  readonly id: string;
  readonly split: 'development' | 'holdout';
  readonly category: RsiCategory;
  readonly prompt: string;
  readonly files: Readonly<Record<string, string>>;
  /** Exact expected bytes for permitted changes. All other fixture files stay unchanged. */
  readonly expected: Readonly<Record<string, string>>;
  /** Require committed, complete read_file results for these fixture paths. */
  readonly requiredReads?: readonly string[];
}

export interface RsiEvaluationSuite {
  readonly version: 1;
  readonly model: string;
  readonly endpoint: string;
  readonly repeats: number;
  readonly maxRequests: number;
  readonly maxTools: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly tasks: readonly RsiEvaluationTask[];
}

export const RSI_EVALUATION_TOOLS = Object.freeze([
  'read_file',
  'list_files',
  'glob',
  'grep',
  'batch_read',
  'edit_file',
  'write_file',
]);

function object(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    (keys && Object.keys(value).some(key => !keys.includes(key)))
  ) {
    throw new Error('Invalid RSI suite object.');
  }
  return value as Record<string, unknown>;
}

function limit(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`RSI suite ${field} must be between ${min} and ${max}.`);
  }
  return value;
}

function fileMap(value: unknown): Record<string, string> {
  const files = object(value);
  const entries = Object.entries(files);
  if (
    entries.length > 24 ||
    entries.some(
      ([path, content]) =>
        !/^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/u.test(path) ||
        path.length > 180 ||
        path.split('/').length > 8 ||
        path
          .split('/')
          .some(segment => ['node_modules', 'orion.md', 'agents.md'].includes(segment)) ||
        typeof content !== 'string' ||
        Buffer.byteLength(content) > 16_384 ||
        content.includes('\0')
    )
  ) {
    throw new Error(
      'RSI fixture files must be small regular text paths without project configuration.'
    );
  }
  return files as Record<string, string>;
}

function parseTask(value: unknown): RsiEvaluationTask {
  const { id, split, category, prompt, files, expected, requiredReads } = object(value, [
    'id',
    'split',
    'category',
    'prompt',
    'files',
    'expected',
    'requiredReads',
  ]);
  if (
    typeof id !== 'string' ||
    !/^[a-z][a-z0-9-]{0,63}$/u.test(id) ||
    (split !== 'development' && split !== 'holdout') ||
    !RSI_CATEGORIES.includes(category as RsiCategory) ||
    typeof prompt !== 'string' ||
    !prompt.trim() ||
    Buffer.byteLength(prompt) > 4096 ||
    prompt.includes('\0')
  ) {
    throw new Error('Invalid RSI task ID, split, category, or prompt.');
  }
  const initial = fileMap(files);
  const checks = fileMap(expected);
  if (
    requiredReads !== undefined &&
    (category !== 'missing_verification' ||
      !Array.isArray(requiredReads) ||
      requiredReads.length === 0 ||
      requiredReads.length > Object.keys(initial).length ||
      new Set(requiredReads).size !== requiredReads.length ||
      !requiredReads.every(
        path => typeof path === 'string' && Object.prototype.hasOwnProperty.call(initial, path)
      ))
  ) {
    throw new Error('RSI requiredReads must list distinct fixture files in a verification task.');
  }
  if (
    Array.isArray(requiredReads) &&
    requiredReads.some(path => initial[path].split('\n').length > DEFAULT_READ_FILE_MAX_LINES)
  ) {
    throw new Error(
      `RSI requiredReads must fit within the read_file default of ${DEFAULT_READ_FILE_MAX_LINES} lines.`
    );
  }
  if (Object.entries(checks).some(([path, content]) => initial[path] === content)) {
    throw new Error('RSI expected changes must differ from the initial fixture.');
  }
  const paths = [...new Set([...Object.keys(initial), ...Object.keys(checks)])].sort();
  if (
    paths.some((path, index) => paths.slice(index + 1).some(other => other.startsWith(`${path}/`)))
  ) {
    throw new Error('RSI fixture contains conflicting file paths.');
  }
  if (
    (category === 'cross_module_callers' && Object.keys(checks).length < 2) ||
    (category === 'local_edit_cost' && Object.keys(checks).length !== 1) ||
    ((category === 'missing_tool' || category === 'missing_verification') &&
      Object.keys(checks).length)
  ) {
    throw new Error('RSI task checks must match its category.');
  }
  return {
    id,
    split,
    category: category as RsiCategory,
    prompt: prompt.trim(),
    files: initial,
    expected: checks,
    ...(requiredReads !== undefined ? { requiredReads: requiredReads as string[] } : {}),
  };
}

/** Fixtures and checks are supplied independently from proposal generation. */
export function parseRsiSuite(value: unknown): RsiEvaluationSuite {
  const { version, model, endpoint, repeats, maxRequests, maxTools, maxTokens, timeoutMs, tasks } =
    object(value, [
      'version',
      'model',
      'endpoint',
      'repeats',
      'maxRequests',
      'maxTools',
      'maxTokens',
      'timeoutMs',
      'tasks',
    ]);
  if (
    version !== 1 ||
    typeof model !== 'string' ||
    !/^[a-z0-9][a-z0-9._:/-]{0,100}$/iu.test(model) ||
    typeof endpoint !== 'string' ||
    !/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1\/?$/u.test(endpoint)
  ) {
    throw new Error(
      'RSI needs one model and an explicitly selected local OpenAI-compatible endpoint.'
    );
  }
  const url = new URL(endpoint);
  if (!url.port) throw new Error('RSI requires an explicit non-default endpoint port.');
  if (!Array.isArray(tasks) || tasks.length < 5 || tasks.length > 12) {
    throw new Error('RSI needs between five and twelve evaluation tasks.');
  }
  const parsed = tasks.map(parseTask);
  if (
    new Set(parsed.map(task => task.id)).size !== parsed.length ||
    !parsed.some(task => task.split === 'development') ||
    !RSI_CATEGORIES.every(category =>
      parsed.some(task => task.split === 'holdout' && task.category === category)
    )
  ) {
    throw new Error(
      'RSI needs distinct task IDs, development samples, and all four holdout categories.'
    );
  }
  const dev = parsed.filter(task => task.split === 'development');
  if (
    parsed.some(
      task =>
        task.split === 'holdout' &&
        dev.some(
          other =>
            other.prompt === task.prompt ||
            JSON.stringify(Object.entries(other.files).sort()) ===
              JSON.stringify(Object.entries(task.files).sort())
        )
    )
  ) {
    throw new Error('RSI development and holdout samples must use distinct prompts and fixtures.');
  }
  return {
    version,
    model,
    endpoint: url.origin + '/v1',
    repeats: limit(repeats, 1, 3, 'repeats'),
    maxRequests: limit(maxRequests, 2, 12, 'maxRequests'),
    maxTools: limit(maxTools, 1, 24, 'maxTools'),
    maxTokens: limit(maxTokens, 128, 64_000, 'maxTokens'),
    timeoutMs: limit(timeoutMs, 1_000, 120_000, 'timeoutMs'),
    tasks: [...dev, ...parsed.filter(task => task.split === 'holdout')],
  };
}

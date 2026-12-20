import type { ToolDetailRef, ToolDetailRepository } from '../runtime/tool-detail-repository';
import { redactTraceText } from '../services/redaction';
import { sanitizeTerminalText } from '../tui-core/style';
import type { TuiTranscriptRecord } from './state';

const READ_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const PREVIEW_LINES = 50;
const MAX_CACHED_OUTPUTS = 32;

function artifactRef(entry: TuiTranscriptRecord): ToolDetailRef | undefined {
  const tool = entry.toolActivity;
  const detail = tool?.outputView?.detailRef;
  const artifactId = tool?.artifactRef?.id ?? detail?.artifactId;
  const callId = tool?.callId ?? detail?.callId;
  if (!artifactId || !callId) return undefined;
  return {
    artifactId,
    callId,
    sequence: tool?.seq ?? detail?.sequence ?? 0,
    outputBytes: tool?.artifactRef?.outputBytes ?? detail?.outputBytes ?? 0,
  };
}

function artifactRefs(entry: TuiTranscriptRecord): ToolDetailRef[] {
  const activity = entry.toolActivity;
  if (activity?.callId && activity.shellOutput?.length) {
    const callId = activity.callId;
    return activity.shellOutput.map(ref => ({
      artifactId: ref.id,
      callId,
      sequence: activity.seq ?? 0,
      outputBytes: ref.retainedBytes,
    }));
  }
  const ref = artifactRef(entry);
  return ref ? [ref] : [];
}

/** Lazily resolves safe tool output for the cells on the transcript page. */
export class TranscriptToolOutput {
  private readonly cache = new Map<string, string | undefined>();
  private generation = 0;
  private loading = false;

  constructor(
    private readonly repository: ToolDetailRepository,
    private readonly cwd: string
  ) {}

  reset(): void {
    this.generation += 1;
    this.loading = false;
    this.cache.clear();
  }

  get(entry: TuiTranscriptRecord): string | undefined {
    const output = entry.toolActivity?.shellOutput;
    if (output?.length && output.some(ref => this.cache.has(ref.id))) {
      return output
        .map(ref => {
          const content = this.cache.get(ref.id);
          const heading = `[${ref.channel} · ${ref.retainedBytes} of ${ref.originalBytes} bytes retained]`;
          const fallback = this.cache.has(ref.id)
            ? 'Output is no longer available.'
            : 'Loading output…';
          return `${heading}\n${content ?? fallback}`;
        })
        .join('\n');
    }
    const id = artifactRef(entry)?.artifactId;
    return id ? this.cache.get(id) : undefined;
  }

  observe(records: Iterable<TuiTranscriptRecord>, updated: () => void): void {
    if (this.loading) return;
    const refs = new Map<string, ToolDetailRef>();
    for (const record of records) {
      for (const ref of artifactRefs(record)) {
        if (ref.artifactId) refs.set(ref.artifactId, ref);
      }
    }
    const next = [...refs].find(([id]) => !this.cache.has(id));
    if (!next) return;
    const [id, ref] = next;
    const generation = this.generation;
    this.loading = true;
    void this.read(ref)
      .catch(() => undefined)
      .then(output => {
        if (generation !== this.generation) return;
        this.loading = false;
        this.cache.set(id, output);
        // Keep current page entries stable while results arrive one by one.
        for (const key of this.cache.keys()) {
          if (this.cache.size <= MAX_CACHED_OUTPUTS) break;
          if (!refs.has(key)) this.cache.delete(key);
        }
        updated();
      });
  }

  private async read(ref: ToolDetailRef): Promise<string | undefined> {
    const readAt = (offsetBytes: number) =>
      this.repository.read(ref, { offsetBytes, limitBytes: READ_BYTES }, this.cwd);
    const first = await readAt(0);
    // The repository uses a zero-length receipt when the safe artifact is missing.
    if (first.totalBytes === 0) return undefined;
    if (first.totalBytes > MAX_OUTPUT_BYTES) {
      const last = await readAt(Math.max(READ_BYTES, first.totalBytes - READ_BYTES));
      const head = first.content.split('\n').slice(0, PREVIEW_LINES).join('\n');
      const tail = last.content.trimEnd().split('\n').slice(-PREVIEW_LINES).join('\n');
      return safeOutput([head, '… Tool output truncated …', tail].join('\n'));
    }
    const pages = [first.content];
    let nextOffset = first.nextOffsetBytes;
    while (nextOffset !== undefined && nextOffset < MAX_OUTPUT_BYTES) {
      const page = await readAt(nextOffset);
      pages.push(page.content);
      if (page.nextOffsetBytes === undefined || page.nextOffsetBytes <= nextOffset) break;
      nextOffset = page.nextOffsetBytes;
    }
    return safeOutput(pages.join(''));
  }
}

function safeOutput(text: string): string {
  return redactTraceText(sanitizeTerminalText(text));
}

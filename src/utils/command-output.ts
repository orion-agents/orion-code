import { truncateToBytes } from './utf8';

/** Keep bounded UTF-8 output with a fixed prefix and a rolling suffix after overflow. */
export class CommandOutputBuffer {
  private head = '';
  private headBytes = 0;
  private tail?: Buffer;
  private tailOffset = 0;
  private readonly markerBytes: number;
  private readonly evidenceMaxBytes: number;
  private evidenceParts: string[] = [];
  private evidenceRetainedBytes = 0;
  private evidenceComplete = false;
  private appendedBytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly marker: string,
    evidenceMaxBytes = 0
  ) {
    this.markerBytes = Buffer.byteLength(marker, 'utf8');
    this.evidenceMaxBytes = evidenceMaxBytes;
  }

  get bytes(): number {
    return this.tail ? this.maxBytes : this.headBytes;
  }

  get truncated(): boolean {
    return this.tail !== undefined;
  }

  /** Total UTF-8 bytes ever appended, including everything dropped from head/tail. */
  get totalBytes(): number {
    return this.appendedBytes;
  }

  /** True when evidence retention is enabled and the stream exceeded its cap. */
  get evidenceCapped(): boolean {
    return this.evidenceMaxBytes > 0 && this.appendedBytes > this.evidenceMaxBytes;
  }

  /** Bytes retained for out-of-band evidence (first N bytes of the stream). */
  get evidenceBytes(): number {
    return this.evidenceRetainedBytes;
  }

  /**
   * First `evidenceMaxBytes` bytes of the stream, cut on a UTF-8 boundary.
   * Empty string when evidence retention is disabled or nothing was captured.
   */
  evidence(): string {
    return this.evidenceParts.join('');
  }

  append(text: string): void {
    const chunk = Buffer.from(text, 'utf8');
    this.appendedBytes += chunk.length;
    this.retainEvidence(text, chunk);
    let bytes = chunk;
    if (!this.tail) {
      if (this.headBytes + bytes.length <= this.maxBytes) {
        this.head += text;
        this.headBytes += bytes.length;
        return;
      }
      bytes = Buffer.concat([Buffer.from(this.head, 'utf8'), bytes]);
      const room = this.maxBytes - this.omissionBytes(this.maxBytes);
      const headBudget = Math.floor(room / 2);
      let headEnd = headBudget;
      while (headEnd > 0 && (bytes[headEnd] & 0xc0) === 0x80) headEnd--;
      this.head = bytes.toString('utf8', 0, headEnd);
      this.headBytes = headEnd;
      this.tail = Buffer.alloc(room - headBudget);
    }

    const tail = this.tail;
    if (!tail.length) return;
    const retained = bytes.subarray(Math.max(0, bytes.length - tail.length));
    const beforeWrap = Math.min(retained.length, tail.length - this.tailOffset);
    retained.copy(tail, this.tailOffset, 0, beforeWrap);
    if (beforeWrap < retained.length) retained.copy(tail, 0, beforeWrap);
    this.tailOffset = (this.tailOffset + retained.length) % tail.length;
  }

  render(maxBytes = this.maxBytes): string {
    if (!this.tail && this.headBytes <= maxBytes) return this.head;
    const markerBytes = this.omissionBytes(maxBytes);
    const room = maxBytes - markerBytes;
    const headBudget = Math.floor(room / 2);
    let tail = this.tail ?? Buffer.from(this.head, 'utf8');
    if (this.tailOffset) {
      tail = Buffer.concat([tail.subarray(this.tailOffset), tail.subarray(0, this.tailOffset)]);
    }
    let start = Math.max(0, tail.length - (room - headBudget));
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
    const head =
      this.headBytes <= headBudget ? this.head : truncateToBytes(this.head, headBudget).text;
    return head + (markerBytes ? this.marker : '') + tail.toString('utf8', start);
  }

  private omissionBytes(budget: number): number {
    return budget > this.markerBytes ? this.markerBytes : 0;
  }

  /** Retain the leading bytes of the stream for out-of-band evidence reads. */
  private retainEvidence(text: string, bytes: Buffer): void {
    if (this.evidenceMaxBytes <= 0 || this.evidenceComplete) return;
    const remaining = this.evidenceMaxBytes - this.evidenceRetainedBytes;
    if (bytes.length <= remaining) {
      this.evidenceParts.push(text);
      this.evidenceRetainedBytes += bytes.length;
      return;
    }
    // Cut the final chunk on a UTF-8 character boundary; later chunks are
    // dropped so the evidence is always a valid prefix of the stream.
    let cut = remaining;
    while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--;
    this.evidenceParts.push(bytes.toString('utf8', 0, cut));
    this.evidenceRetainedBytes += cut;
    this.evidenceComplete = true;
  }
}

import { truncateToBytes } from './utf8';

/** Keep bounded UTF-8 output with a fixed prefix and a rolling suffix after overflow. */
export class CommandOutputBuffer {
  private head = '';
  private headBytes = 0;
  private tail?: Buffer;
  private tailOffset = 0;
  private readonly markerBytes: number;

  constructor(
    private readonly maxBytes: number,
    private readonly marker: string
  ) {
    this.markerBytes = Buffer.byteLength(marker, 'utf8');
  }

  get bytes(): number {
    return this.tail ? this.maxBytes : this.headBytes;
  }

  get truncated(): boolean {
    return this.tail !== undefined;
  }

  append(text: string): void {
    let bytes = Buffer.from(text, 'utf8');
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
}

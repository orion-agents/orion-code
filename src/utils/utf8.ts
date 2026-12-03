/** Clip UTF-8 text to a byte budget without splitting a character. */
export function truncateToBytes(text: string, maxBytes: number): { text: string; bytes: number } {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, bytes: buffer.length };
  let cut = Math.max(0, maxBytes);
  while (cut > 0 && (buffer[cut] & 0xc0) === 0x80) cut--;
  return { text: buffer.subarray(0, cut).toString('utf8'), bytes: cut };
}

import { decodePrintStdin, InvalidPrintStdinEncodingError } from '../src/print-ui/stdin';

async function* chunkByByte(bytes: Buffer): AsyncIterable<Buffer> {
  for (let index = 0; index < bytes.length; index += 1) {
    yield bytes.subarray(index, index + 1);
  }
}

describe('Print stdin decoding', () => {
  const prompt = '输入 🧪\nline 2';
  const utf8 = Buffer.from(prompt);
  const utf16 = Buffer.from(prompt, 'utf16le');
  test.each([
    ['UTF-8', utf8],
    ['UTF-8 BOM', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8])],
    ['UTF-16LE BOM', Buffer.concat([Buffer.from([0xff, 0xfe]), utf16])],
    ['UTF-16BE BOM', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()])],
  ])('preserves %s characters even when a pipe splits every byte', async (_label, bytes) => {
    await expect(decodePrintStdin(chunkByByte(bytes))).resolves.toBe(prompt);
  });

  test.each([
    ['an empty stream', Buffer.alloc(0), ''],
    ['a short prompt', Buffer.from('ok'), 'ok'],
    ['a BOM-only stream', Buffer.from([0xff, 0xfe]), ''],
    ['a valid replacement character', Buffer.from('\ufffd'), '\ufffd'],
  ])('preserves %s', async (_label, bytes, expected) => {
    await expect(decodePrintStdin(chunkByByte(bytes))).resolves.toBe(expected);
  });

  test.each([
    ['invalid UTF-8', [0x61, 0x62, 0xc3, 0x28]],
    ['an incomplete UTF-8 character at EOF', [0x61, 0x62, 0xf0, 0x9f]],
    ['an incomplete UTF-16 code unit at EOF', [0xfe, 0xff, 0x00]],
    ['an invalid UTF-16 surrogate', [0xff, 0xfe, 0x00, 0xd8]],
    ['UTF-32LE BOM', [0xff, 0xfe, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00]],
    ['UTF-32BE BOM', [0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x61]],
  ])('rejects %s', async (_label, bytes) => {
    await expect(decodePrintStdin(chunkByByte(Buffer.from(bytes)))).rejects.toThrow(
      InvalidPrintStdinEncodingError
    );
  });
});

import { TextDecoder } from 'node:util';

export class InvalidPrintStdinEncodingError extends Error {
  constructor() {
    super(
      'Print stdin must be valid UTF-8 or BOM-marked UTF-16. Convert the input to UTF-8 and retry.'
    );
    this.name = 'InvalidPrintStdinEncodingError';
  }
}

const utf32LeBom = Buffer.from([0xff, 0xfe, 0x00, 0x00]);
const utf32BeBom = Buffer.from([0x00, 0x00, 0xfe, 0xff]);

function createDecoder(prefix: Buffer): TextDecoder {
  const bom = prefix.subarray(0, 4);
  if (bom.equals(utf32LeBom) || bom.equals(utf32BeBom)) {
    throw new InvalidPrintStdinEncodingError();
  }

  let encoding = 'utf-8';
  if (bom[0] === 0xff && bom[1] === 0xfe) encoding = 'utf-16le';
  if (bom[0] === 0xfe && bom[1] === 0xff) encoding = 'utf-16be';
  return new TextDecoder(encoding, { fatal: true });
}

function decode(decoder: TextDecoder, bytes?: Buffer): string {
  try {
    return decoder.decode(bytes, { stream: bytes !== undefined });
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
    ) {
      throw new InvalidPrintStdinEncodingError();
    }
    throw error;
  }
}

/** Read bytes until EOF without replacing invalid characters or buffering a second full copy. */
export async function decodePrintStdin(chunks: AsyncIterable<Buffer>): Promise<string> {
  let decoder: TextDecoder | undefined;
  let prefix: Buffer | undefined;
  let input = '';

  for await (const chunk of chunks) {
    if (decoder) {
      input += decode(decoder, chunk);
      continue;
    }

    const bytes = prefix?.length ? Buffer.concat([prefix, chunk]) : chunk;
    if (bytes.length < 4) {
      prefix = bytes;
      continue;
    }
    // Four bytes distinguish a UTF-16 signature from a UTF-32 signature.
    decoder = createDecoder(bytes);
    input += decode(decoder, bytes);
    prefix = undefined;
  }

  if (!decoder) {
    if (!prefix) return '';
    decoder = createDecoder(prefix);
    input = decode(decoder, prefix);
  }
  return input + decode(decoder);
}

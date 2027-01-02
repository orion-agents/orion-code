import { lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ValidateFunction } from 'ajv';
import { atomicWriteFileSync } from '../services/atomic-write';
import type { StructuredOutputSchema } from '../services/llm';

export class PrintDeliveryError extends Error {
  constructor(
    readonly reasonCode:
      | 'invalid_output_schema'
      | 'missing_final_output'
      | 'invalid_final_json'
      | 'output_schema_mismatch'
      | 'output_write_failed',
    message: string
  ) {
    super(message);
    this.name = 'PrintDeliveryError';
  }
}

export interface PrintDelivery {
  readonly schema?: StructuredOutputSchema;
  deliver(finalReply: string | undefined): void;
}

/** Prepare the requested schema and destination before starting the Print turn. */
export async function preparePrintDelivery(options: {
  outputSchemaPath?: string;
  lastMessagePath?: string;
}): Promise<PrintDelivery | undefined> {
  if (options.outputSchemaPath === undefined && options.lastMessagePath === undefined) {
    return undefined;
  }

  const schema = options.outputSchemaPath && (await compileSchema(options.outputSchemaPath));
  const outputFile = options.lastMessagePath && resolve(options.lastMessagePath);
  if (outputFile) checkOutputDestination(outputFile);
  return {
    schema: schema ? schema.document : undefined,
    deliver(finalReply) {
      if (!finalReply?.trim()) {
        throw new PrintDeliveryError(
          'missing_final_output',
          'The completed Print turn has no final model reply to deliver.'
        );
      }
      if (schema) validateFinalOutput(finalReply, schema.validate);
      if (!outputFile) return;
      checkOutputDestination(outputFile);
      try {
        const content = finalReply.endsWith('\n') ? finalReply : `${finalReply}\n`;
        atomicWriteFileSync(outputFile, content, { mode: 0o600, fsync: true });
      } catch (error) {
        throw new PrintDeliveryError(
          'output_write_failed',
          `Cannot write the final Print reply. ${errorMessage(error)}`
        );
      }
    },
  };
}

function checkOutputDestination(outputFile: string): void {
  const parent = dirname(outputFile);
  try {
    if (!statSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`The parent directory must exist: ${parent}`);
    }
    const destination = lstatSync(outputFile, { throwIfNoEntry: false });
    if (destination && !destination.isFile()) {
      throw new Error(`The destination must be a regular file or a new path: ${outputFile}`);
    }
  } catch (error) {
    throw new PrintDeliveryError(
      'output_write_failed',
      `Cannot write the final Print reply. ${errorMessage(error)}`
    );
  }
}

async function compileSchema(path: string): Promise<{
  document: StructuredOutputSchema;
  validate: ValidateFunction;
}> {
  try {
    if (!statSync(path).isFile()) throw new Error('Expected a regular JSON Schema file.');
    const document: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (
      typeof document !== 'boolean' &&
      (document === null || typeof document !== 'object' || Array.isArray(document))
    ) {
      throw new Error('A JSON Schema must be an object or boolean.');
    }
    const schema = document as StructuredOutputSchema;
    const dialect = typeof schema === 'object' ? schema.$schema : undefined;
    const draft2020 =
      typeof dialect === 'string' &&
      /^https:\/\/json-schema\.org\/draft\/2020-12\/schema#?$/u.test(dialect);
    const [{ default: Ajv }, { default: addFormats }] = await Promise.all([
      draft2020 ? import('ajv/dist/2020') : import('ajv'),
      import('ajv-formats'),
    ]);
    const compiler = new Ajv({
      strictSchema: true,
      strictTypes: false,
      strictTuples: false,
      ownProperties: true,
    });
    addFormats(compiler);
    if (
      dialect === 'https://json-schema.org/draft-07/schema#' ||
      dialect === 'https://json-schema.org/draft-07/schema'
    ) {
      compiler.addSchema(
        { $ref: 'http://json-schema.org/draft-07/schema#' },
        'https://json-schema.org/draft-07/schema'
      );
    }
    const validate = compiler.compile(schema);
    if ('$async' in validate && validate.$async) {
      throw new Error('Asynchronous JSON Schema extensions are unsupported.');
    }
    return { document: schema, validate };
  } catch (error) {
    throw new PrintDeliveryError(
      'invalid_output_schema',
      `Cannot load the Print output schema. ${errorMessage(error)}`
    );
  }
}

function validateFinalOutput(reply: string, validate: ValidateFunction): void {
  let value: unknown;
  try {
    value = JSON.parse(reply);
  } catch {
    throw new PrintDeliveryError('invalid_final_json', 'The final Print reply is not valid JSON.');
  }
  if (validate(value)) return;
  const issue = validate.errors?.[0];
  const detail = issue ? ` ${issue.instancePath || '/'} ${issue.message ?? 'is invalid'}.` : '';
  throw new PrintDeliveryError(
    'output_schema_mismatch',
    `The final Print reply does not match the JSON Schema.${detail}`
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

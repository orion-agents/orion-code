import { buildTool } from '../../framework/tool';
import { coreToolDescriptorV1 } from '../../runtime/core-tools/descriptors';
import { FileToolDetailRepository } from '../../runtime/tool-detail-repository';
import { validateOptionalSafeInteger } from './common';

const descriptor = coreToolDescriptorV1('read_tool_output');
const repository = new FileToolDetailRepository();

export const coreTool = buildTool({
  name: descriptor.name,
  aliases: [...descriptor.aliases],
  description: descriptor.description,
  parameters: structuredClone(descriptor.parameters),
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  validateInput: args => {
    if (typeof args.artifactId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(args.artifactId)) {
      return 'read_tool_output requires an exact artifact ID from a tool receipt.';
    }
    return (
      validateOptionalSafeInteger(
        args,
        'read_tool_output',
        'offsetBytes',
        0,
        Number.MAX_SAFE_INTEGER
      ) ?? validateOptionalSafeInteger(args, 'read_tool_output', 'limitBytes', 4, 8192)
    );
  },
  async execute(args, context) {
    const artifactId = String(args.artifactId);
    const ref = context.resolveToolOutputArtifact?.(artifactId);
    const unavailable = () => ({
      success: false,
      output: '',
      error: 'Tool output is unavailable or is not referenced by this session.',
    });
    if (!ref) return unavailable();
    const page = await repository.read(
      ref,
      {
        offsetBytes: Number(args.offsetBytes ?? 0),
        limitBytes: Number(args.limitBytes ?? 4096),
      },
      context.cwd
    );
    if (!page.redacted && page.totalBytes === 0) return unavailable();
    const { content, ...metadata } = page;
    return {
      success: true,
      output: content,
      metadata: {
        ...(ref.sourceExitCode !== undefined ? { sourceExitCode: ref.sourceExitCode } : {}),
        ...metadata,
        callId: ref.callId,
        artifactId,
      },
    };
  },
});

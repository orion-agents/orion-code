/** Loopback evaluation adapter shared by both binaries in a paired comparison. */
export function createResponsesBridge() {
  const outputByCall = new Map();

  return {
    request(body, maxOutputTokens) {
      const input = body.messages.flatMap(message => {
        if (message.role === 'tool') {
          return [
            {
              type: 'function_call_output',
              call_id: message.tool_call_id,
              output: message.content,
            },
          ];
        }
        const calls = message.tool_calls ?? [];
        const previousOutput = outputByCall.get(calls[0]?.id);
        if (previousOutput) return previousOutput;
        const content = Array.isArray(message.content)
          ? message.content.map(part => {
              if (part.type !== 'text') throw Error('The paired benchmark only accepts text');
              return {
                type: message.role === 'assistant' ? 'output_text' : 'input_text',
                text: part.text,
              };
            })
          : message.content;
        const text = content?.length ? [{ role: message.role, content }] : [];
        return [
          ...text,
          ...calls.map(call => ({
            type: 'function_call',
            call_id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          })),
        ];
      });
      return {
        model: body.model,
        input,
        store: false,
        max_output_tokens: maxOutputTokens,
        include: ['reasoning.encrypted_content'],
        tools: (body.tools ?? []).map(tool => ({
          type: tool.type,
          ...tool.function,
          strict: false,
        })),
      };
    },

    response(result) {
      const calls = result.output.filter(item => item.type === 'function_call');
      if (calls.length) outputByCall.set(calls[0].call_id, result.output);
      const content = result.output
        .filter(item => item.type === 'message')
        .flatMap(item => item.content)
        .map(part =>
          part.type === 'output_text' ? part.text : part.type === 'refusal' ? part.refusal : ''
        )
        .join('');
      const toolCalls = calls.map((item, index) => ({
        index,
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      }));
      const finish =
        result.status === 'incomplete' ? 'length' : calls.length ? 'tool_calls' : 'stop';
      const usage = result.usage && {
        prompt_tokens: result.usage.input_tokens,
        completion_tokens: result.usage.output_tokens,
        total_tokens: result.usage.total_tokens,
        prompt_tokens_details: result.usage.input_tokens_details,
        completion_tokens_details: result.usage.output_tokens_details,
      };
      const base = { id: result.id, model: result.model, object: 'chat.completion.chunk' };
      const delta = {
        role: 'assistant',
        ...(content ? { content } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      };
      return {
        usage,
        events: [
          { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
          ...(usage ? [{ ...base, choices: [], usage }] : []),
        ],
      };
    },
  };
}

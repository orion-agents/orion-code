const { createInterface } = require('node:readline');

const limit = 4 * 1024 * 1024;
const input = createInterface({ input: process.stdin });

input.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const reply = result => JSON.stringify({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') {
    process.stdout.write(
      reply({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'frame-fixture', version: '1' },
      }) + '\n'
    );
    return;
  }
  if (method === 'tools/list') {
    process.stdout.write(
      reply({
        tools: [
          {
            name: 'echo',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ],
      }) + '\n'
    );
    return;
  }
  if (method !== 'tools/call') return;

  const scenario = params.arguments.text;
  const result = { content: [{ type: 'text', text: 'FRAME_LIMIT_OK' }] };
  if (scenario === 'small') {
    process.stdout.write(reply(result) + '\n');
    return;
  }
  const frameBytes = scenario === 'oversize' || scenario === 'unterminated' ? limit + 1 : limit;
  result.content[0].text += 'x'.repeat(frameBytes - Buffer.byteLength(reply(result)));
  const frame = Buffer.from(reply(result));
  const tail = frame.length - 48;
  const following = '\n{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n';
  // Finish the frame and send the following notification in one small pipe write.
  process.stdout.write(frame.subarray(0, tail), () => {
    setTimeout(() => {
      const suffix = scenario === 'unterminated' ? '' : following;
      process.stdout.write(Buffer.concat([frame.subarray(tail), Buffer.from(suffix)]));
    }, 80);
  });
});

import type { AgentContext, SessionUpdate } from '@agentclientprotocol/sdk';
import { AcpSessionUpdates } from '../src/acp/session-updates';

function fixture() {
  const recorded: SessionUpdate[] = [];
  const request = jest.fn();
  const client = {
    request,
    notify: async (_method: string, params: { sessionId: string; update: SessionUpdate }) => {
      expect(params.sessionId).toBe('fixture-session');
      recorded.push(params.update);
    },
  } as unknown as AgentContext;
  const updates = new AcpSessionUpdates('fixture-session', client, jest.fn());
  return { recorded, request, updates };
}

describe('ACP Thread update projection', () => {
  test('sends each visible assistant chunk once and exposes user messages during replay', async () => {
    const { recorded, updates } = fixture();
    updates.append({ role: 'assistant', title: 'reasoning', content: 'internal reasoning' });
    updates.append({ role: 'user', content: 'live prompt' });
    const id = updates.append({ role: 'assistant', content: '' });
    updates.update(id, { content: 'first' });
    updates.update(id, { content: 'first · second' });
    updates.finalize(id, { content: 'first · second' });
    updates.setReplaying(true);
    updates.append({ role: 'user', content: 'replayed prompt' });
    await updates.flush();

    expect(recorded).toEqual([
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: id,
        content: { type: 'text', text: 'first' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: id,
        content: { type: 'text', text: ' · second' },
      },
      {
        sessionUpdate: 'user_message_chunk',
        messageId: expect.any(String),
        content: { type: 'text', text: 'replayed prompt' },
      },
    ]);
  });

  test('sends the pending invocation before asking for permission and only authorizes the selected call', async () => {
    const { recorded, request, updates } = fixture();
    request.mockImplementation(async (_method, params) => {
      expect(recorded).toEqual([
        expect.objectContaining({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          status: 'pending',
        }),
      ]);
      expect(params.toolCall.toolCallId).toBe('call-1');
      return { outcome: { outcome: 'selected', optionId: 'allow-once' } };
    });
    await expect(
      updates.confirm({ invocationId: 'call-1', name: 'write_file', args: {} })
    ).resolves.toBe(true);
    updates.toolStarted({ callId: 'call-1', name: 'write_file', args: {}, sequence: 1 });
    updates.toolFinished({
      callId: 'call-1',
      name: 'write_file',
      args: {},
      sequence: 1,
      success: true,
      duration: 1,
    });
    await updates.flush();

    expect(recorded.map(update => ('status' in update ? update.status : undefined))).toEqual([
      'pending',
      'in_progress',
      'completed',
    ]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  test('rejects approvals cancelled during the request or returned with unknown options', async () => {
    const { recorded, request, updates } = fixture();
    const stop = new AbortController();
    request.mockImplementationOnce(async (_method, _params, options) => {
      expect(options).toEqual({ cancellationSignal: stop.signal, stopWaitingOnCancel: true });
      stop.abort();
      return { outcome: { outcome: 'selected', optionId: 'allow-once' } };
    });
    await expect(
      updates.confirm({
        invocationId: 'cancelled',
        name: 'exec_command',
        args: {},
        abortSignal: stop.signal,
      })
    ).resolves.toBe(false);
    request.mockResolvedValueOnce({ outcome: { outcome: 'selected', optionId: 'not-an-option' } });
    await expect(
      updates.confirm({
        invocationId: 'invalid',
        name: 'exec_command',
        args: {},
      })
    ).resolves.toBe(false);
    expect(recorded.map(update => ('status' in update ? update.status : undefined))).toEqual([
      'pending',
      'pending',
    ]);
  });
});

import { AgentRuntimeController } from '../src/runtime/agent-runtime-controller';
import type { OrionCodeUiRuntime } from '../src/runtime/ui-events';

describe('operation-specific tool approval', () => {
  function createController() {
    const updateSettings = jest.fn();
    const runtime = {
      cwd: '/tmp/orion-approval',
      store: { getSnapshot: () => ({ agentMode: 'interactive' }) },
      getSession: () => null,
      shutdown: jest.fn(),
      updateSettings,
    } as unknown as OrionCodeUiRuntime;
    const controller = new AgentRuntimeController({
      runtime,
      eventSink: { emit: jest.fn() },
      runner: { runInput: jest.fn(async () => undefined) },
    });
    return { controller, updateSettings };
  }

  it('applies approval to one pending operation only', async () => {
    const { controller, updateSettings } = createController();
    const request = { name: 'exec_command', args: { command: 'git push' } };
    const first = controller.requestToolPermission(request);
    const second = controller.requestToolPermission(request);
    const [firstPending, secondPending] = controller.getPendingPermissions();

    expect(
      controller.handle({
        type: 'permission_decision',
        requestId: firstPending.id,
        approved: true,
      })
    ).toEqual({ type: 'permission_decision_recorded' });
    await expect(first).resolves.toBe(true);
    expect(controller.getPendingPermissions()).toEqual([secondPending]);

    controller.handle({
      type: 'permission_decision',
      requestId: secondPending.id,
      approved: false,
    });
    await expect(second).resolves.toBe(false);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it.each(['project', 'global'] as const)('rejects a durable %s grant', async scope => {
    const { controller, updateSettings } = createController();
    const pending = controller.requestToolPermission({
      name: 'exec_command',
      args: { command: 'git push' },
    });
    const [request] = controller.getPendingPermissions();

    expect(
      controller.handle({
        type: 'permission_decision',
        requestId: request.id,
        approved: true,
        scope: scope as never,
      })
    ).toMatchObject({ type: 'permission_decision_failed' });
    await expect(pending).resolves.toBe(false);
    expect(controller.getPendingPermissions()).toEqual([]);
    expect(updateSettings).not.toHaveBeenCalled();
  });
});

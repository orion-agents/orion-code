import { findCommand } from '../src/commands';
import type { CommandContext } from '../src/commands/types';
import { AgentModeLifecycleController } from '../src/framework/agent-mode';
import { buildSystemPrompt } from '../src/framework/prompt';
import { Store } from '../src/framework/store';
import type { PlanReviewResolutionReceiptV1 } from '../src/runtime/plan-review';
import type { PlanReviewProjectionV1 } from '../src/runtime/thread-projection';
import { loadConfig } from '../src/services/config';
import { TOOLS } from './support/legacy-tools';

describe('/plan durable lifecycle contract', () => {
  function context(): CommandContext {
    const config = loadConfig({ apiKey: 'test-key', model: 'test-model' });
    const store = new Store({ config, tools: TOOLS, currentModel: config.model });
    return {
      cwd: process.cwd(),
      config,
      store,
      llm: null,
      agentModeLifecycle: new AgentModeLifecycleController(store),
    };
  }

  it('uses /plan as the user entry and preserves the pre-PLAN execution mode', async () => {
    const ctx = context();
    ctx.agentModeLifecycle!.setMode('auto');
    const result = await findCommand('plan')!.execute(ctx, 'refactor the parser safely');

    expect(result).toMatchObject({
      success: true,
      continueAsChat: true,
      chatInput: 'refactor the parser safely',
    });
    expect(ctx.store.getSnapshot()).toMatchObject({
      agentMode: 'plan',
      planMode: true,
      planReturnMode: 'auto',
      currentPlan: null,
    });
  });

  it('does not expose model-facing enter/exit mode tools', () => {
    const names = TOOLS.map(tool => tool.name);
    expect(names).not.toContain('enter_plan_mode');
    expect(names).not.toContain('exit_plan_mode');
  });

  it('cancels an awaiting review without silently leaving PLAN mode', async () => {
    const ctx = context();
    ctx.agentModeLifecycle!.setMode('plan');
    ctx.store.setState({ currentPlan: 'Reviewed plan content' });
    const awaiting: PlanReviewProjectionV1 = {
      reviewId: 'review-id',
      planDigest: 'plan-digest',
      planReceiptDigest: 'plan-receipt-digest',
      status: 'awaiting_review',
      revision: 'review-revision',
      createdAt: 1,
      createdModel: 'test-model',
      returnMode: 'build',
      requestedSeq: 1,
    };
    const cancelled: PlanReviewResolutionReceiptV1 = {
      receiptId: 'receipt-id',
      state: { ...awaiting, status: 'cancelled', resolvedAt: 2, resolvedSeq: 2 },
      admission: { status: 'cancelled' },
      digest: 'receipt-digest',
    };
    ctx.getPlanReviewState = jest.fn(async () => awaiting);
    ctx.reviewPlan = jest.fn(async () => cancelled);

    await expect(findCommand('plan')!.execute(ctx, 'cancel')).resolves.toMatchObject({
      success: true,
    });
    expect(ctx.store.getSnapshot().agentMode).toBe('plan');
    expect(ctx.store.getSnapshot().currentPlan).toBeNull();
  });

  it('instructs PLAN to use the shared tools and finish through a durable receipt', () => {
    const planning = buildSystemPrompt({
      cwd: process.cwd(),
      platform: process.platform,
      nodeVersion: process.version,
      tools: TOOLS,
      agentMode: 'plan',
    }).dynamic;

    expect(planning).toContain('[Plan Mode]');
    expect(planning.match(/\[Plan Mode\]/gu)).toHaveLength(1);
    expect(planning).toContain('typed PlanReceipt');
    expect(planning).not.toContain('durable grants');
    expect(planning).toContain('separate logical request');
    expect(planning).not.toContain('exit_plan_mode');
    expect(planning).not.toContain('Do not edit files');
  });
});

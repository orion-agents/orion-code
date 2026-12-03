import { DEFAULT_LOOP_BUDGET } from '../src/framework';
import { resolveRuntimeLoopBudget } from '../src/runtime/loop-budget';

describe('runtime loop budget', () => {
  it('keeps the conservative default for simple chat', () => {
    expect(resolveRuntimeLoopBudget('hello', {})).toEqual({
      maxModelVisibleToolBytes: DEFAULT_LOOP_BUDGET.maxModelVisibleToolBytes,
      profile: 'default',
      baseProfile: 'default',
      configOverride: false,
    });
  });

  it('raises budget for complex Chinese coding tasks', () => {
    expect(resolveRuntimeLoopBudget('完成本次开发，修复所有测试问题', {})).toMatchObject({
      maxModelVisibleToolBytes: 96 * 1024,
      profile: 'complex',
      baseProfile: 'complex',
    });
  });

  it('treats explicit large or multi-step tasks as complex work', () => {
    for (const input of [
      '这是一个大的任务，继续做完整优化',
      '长任务：检查并修复项目',
      '多步骤完成这个能力',
      '按计划执行完整开发',
      '继续',
      'large task: continue implementation',
    ]) {
      expect(resolveRuntimeLoopBudget(input, {})).toMatchObject({
        maxModelVisibleToolBytes: 96 * 1024,
      });
    }
  });

  it('inherits complex task budget from restored harness context for continuation inputs', () => {
    expect(
      resolveRuntimeLoopBudget(
        '继续',
        {},
        {
          rootObjective: '完成一个大的任务：多步骤修复 agent-loop、harness、session 并验证',
          activeInstruction: '接着执行当前计划',
        }
      )
    ).toMatchObject({
      maxModelVisibleToolBytes: 96 * 1024,
    });
  });

  it('raises budget further for release tasks', () => {
    expect(resolveRuntimeLoopBudget('push, PR, npm publish', {})).toMatchObject({
      maxModelVisibleToolBytes: 128 * 1024,
      profile: 'release',
      baseProfile: 'release',
    });
  });

  it('does not classify an English release token joined to Chinese text as a release command', () => {
    expect(resolveRuntimeLoopBudget('push仓库', {})).toMatchObject({
      profile: 'default',
      baseProfile: 'default',
    });
    expect(resolveRuntimeLoopBudget('推送仓库', {})).toMatchObject({
      profile: 'release',
      baseProfile: 'release',
    });
  });

  it('lets configuration override the tool output compression allowance', () => {
    expect(
      resolveRuntimeLoopBudget('push, PR, npm publish', {
        agentLoop: {
          budget: {
            maxModelVisibleToolBytes: 256 * 1024,
          },
        },
      })
    ).toEqual({
      maxModelVisibleToolBytes: 256 * 1024,
      profile: 'config',
      baseProfile: 'release',
      configOverride: true,
    });
  });
});

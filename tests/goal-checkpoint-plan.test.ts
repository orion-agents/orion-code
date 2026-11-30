import { createContextCapsule, normalizeContextCapsule } from '../src/harness/capsule';
import { createTaskContract } from '../src/harness/contract';
import type { ContextLedgerEntry } from '../src/harness/types';

describe('Goal checkpoint work projection', () => {
  test('derives stable work items from authoritative criteria including passed and authorized waiver states', () => {
    const contract = createTaskContract(
      'Run npm test.\nRun npm run build.\nRun npm run lint.',
      '/repo'
    );
    const criteria = contract.criteria!;
    criteria[0].status = 'passed';
    criteria[0].evidenceRefs = ['verification:test'];
    criteria[1].status = 'waived';
    criteria[1].waiver = { authorizedBy: 'user', reason: 'Explicitly excluded', at: 1 };
    criteria[2].status = 'failed';
    const capsule = createContextCapsule(contract, []);
    expect(capsule.currentPlan).toEqual([
      {
        id: criteria[0].id,
        title: criteria[0].statement,
        status: 'completed',
        evidence: ['verification:test'],
      },
      { id: criteria[1].id, title: criteria[1].statement, status: 'completed', evidence: [] },
      { id: criteria[2].id, title: criteria[2].statement, status: 'pending', evidence: [] },
    ]);
    expect(capsule.openTodos).toEqual([]);
    expect(capsule.nextAction).toContain(contract.userIntent.replace(/\s+/g, ' '));
    const followUp = { ...contract, userIntent: 'Report the current status.' };
    const normalized = normalizeContextCapsule(capsule, followUp);
    expect(normalized.currentPlan).toEqual(capsule.currentPlan);
    expect(normalized.openTodos).toEqual([]);
    expect(normalized.nextAction).toContain('Report the current status.');
    expect(normalized.nextAction).not.toBe(criteria[2].statement);
    expect(createContextCapsule(contract, []).currentPlan.map(step => step.id)).toEqual(
      criteria.map(item => item.id)
    );
  });

  test('explicit todos take precedence and an unauthorized waiver remains unfinished', () => {
    const contract = createTaskContract('Run npm test.', '/repo');
    contract.criteria![0].status = 'waived';
    expect(createContextCapsule(contract, []).currentPlan[0].status).toBe('pending');
    const todo: ContextLedgerEntry = {
      id: 'todo:authored',
      type: 'todo',
      content: 'Inspect fixture',
      source: { kind: 'agent' },
      importance: 3,
      ttl: 'task',
      createdAt: 1,
    };
    const capsule = createContextCapsule(contract, [todo]);
    expect(capsule.currentPlan).toEqual([
      { id: todo.id, title: todo.content, status: 'in_progress' },
    ]);
    expect(capsule.openTodos).toEqual([todo.content]);
    expect(normalizeContextCapsule(capsule, contract).nextAction).toBe(todo.content);
    expect(createContextCapsule(undefined, []).currentPlan).toEqual([]);
  });
});

import { createContextHarness } from '../src/harness';
import { classifyDirectVerificationCommand } from '../src/framework/verification-command';
import { requestedLocalChecks } from '../src/harness/verification';

const scope = '/repo';
const checker = 'python3 inspect_fixture.py';
const workflow = 'Verify the recommendation workflow using three samples.';

function createHarness() {
  return createContextHarness({
    cwd: scope,
    modelId: 'fixture',
    requireLocalVerificationReceipt: true,
    config: { completionGate: 'block' },
  });
}

function recordCheck(
  harness: ReturnType<typeof createHarness>,
  command: string,
  cwd: string,
  success = true
): void {
  const kind = classifyDirectVerificationCommand(command) ?? 'generic';
  const toolReceiptDigest = `receipt-${harness.toJSON().ledger.length}`;
  harness.recordToolResult({
    name: 'exec_command',
    args: { command, cwd },
    result: JSON.stringify({ success, exitCode: success ? 0 : 1 }),
    success,
    duration: 1,
    toolReceiptDigest,
    verification: { kind, command, cwd, toolReceiptDigest, passed: success },
  });
}

describe('explicit workflow verification', () => {
  test('a generic requirement rejects an unrelated file assertion, including a saved link', () => {
    const harness = createHarness();
    harness.updateContractFromUserInput(workflow);
    recordCheck(harness, 'test -s unrelated.txt', scope);
    const state = harness.toJSON();
    const criterion = state.contract!.criteria![0];
    expect(criterion.evidenceRefs).toEqual([]);
    criterion.evidenceRefs.push(state.ledger.at(-1)!.id);

    const restored = createContextHarness({
      cwd: scope,
      modelId: 'fixture',
      state,
      requireLocalVerificationReceipt: true,
      config: { completionGate: 'block' },
    });
    expect(restored.beforeComplete()).toMatchObject({
      canComplete: false,
      missing: [
        expect.stringContaining('Specify the exact checker command and its working directory'),
      ],
      criterionResults: [expect.objectContaining({ status: 'pending', missingKinds: ['generic'] })],
    });
  });

  test('compares the exact selector, directory, current outcome, and workspace revision', () => {
    const harness = createHarness();
    harness.updateContractFromUserInput(
      `Run \`${checker}\` in \`workflow\` to verify the recommendations.`
    );
    recordCheck(harness, checker, scope);
    recordCheck(harness, checker + ' --quick', scope + '/workflow');
    expect(harness.beforeComplete().canComplete).toBe(false);

    recordCheck(harness, checker, scope + '/workflow', false);
    expect(harness.beforeComplete()).toMatchObject({
      canComplete: false,
      missing: [expect.stringContaining('Verification failed')],
    });

    recordCheck(harness, checker, scope + '/workflow');
    expect(harness.beforeComplete().canComplete).toBe(true);
    harness.noteIndeterminateWorkspaceChange();
    expect(harness.beforeComplete()).toMatchObject({
      canComplete: false,
      missing: [expect.stringContaining('Verification stale')],
    });
  });

  test('a custom selector defaults to the project root and never accepts a command chain', () => {
    const harness = createHarness();
    harness.updateContractFromUserInput(`Run \`${checker}\` to verify the recommendations.`);
    recordCheck(harness, checker, scope + '/other');
    expect(harness.beforeComplete().canComplete).toBe(false);
    recordCheck(harness, checker, scope);
    expect(harness.beforeComplete().canComplete).toBe(true);
    expect(requestedLocalChecks(`Run \`${checker} && printf result\` to verify output.`)).toEqual(
      []
    );
  });

  test('preserves whitespace and case in literal arguments', () => {
    const harness = createHarness();
    const upper = checker + ' --label "Case  ID"';
    const lower = checker + ' --label "case  id"';
    harness.updateContractFromUserInput(
      `Run \`${upper}\` to verify one result.\nRun \`${lower}\` to verify the other.`
    );
    expect(new Set(harness.toJSON().contract?.criteria?.map(criterion => criterion.id)).size).toBe(
      2
    );
    recordCheck(harness, upper.replace('  ', ' '), scope);
    recordCheck(harness, lower, scope);
    expect(harness.beforeComplete().canComplete).toBe(false);
    recordCheck(harness, upper, scope);
    expect(harness.beforeComplete().canComplete).toBe(true);
  });

  test('explicit replacement binds one prior unbound requirement and clears its old proof', () => {
    const harness = createHarness();
    harness.updateContractFromUserInput(workflow);
    const previous = harness.toJSON().contract!.criteria![0];
    harness.updateContractFromUserInput(
      `Replace the previous verification with \`${checker}\` in \`workflow\` and verify the recommendations.`
    );
    expect(harness.toJSON().contract?.criteria).toEqual([
      expect.objectContaining({ id: previous.id, evidenceRefs: [], status: 'pending' }),
    ]);
    expect(harness.beforeComplete().canComplete).toBe(false);
    recordCheck(harness, checker, scope + '/workflow');
    expect(harness.beforeComplete().canComplete).toBe(true);
  });

  test('an explicit Goal binding preserves another required check', () => {
    const harness = createHarness();
    harness.updateContractFromUserInput(workflow + '\nRun `npm test -- expected`.', 'goal-1');
    const previous = harness.toJSON().contract!.criteria!;
    harness.observeGoalSteering(
      `Replace the generic verification with \`${checker}\` in \`workflow\`.`,
      'goal-1'
    );
    expect(harness.toJSON().contract!.criteria!.map(criterion => criterion.id)).toEqual(
      previous.map(criterion => criterion.id)
    );
    recordCheck(harness, checker, scope + '/workflow');
    expect(harness.beforeComplete(true, true).canComplete).toBe(false);
    recordCheck(harness, 'npm test -- expected', scope);
    expect(harness.beforeComplete(true, true).canComplete).toBe(true);
  });
});

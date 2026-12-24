import { buildHarnessContext } from '../src/harness/assembler';
import { createContextCapsule } from '../src/harness/capsule';
import { buildEvidenceIndex, estimateTokens } from '../src/harness/evidence';
import type { ContextLedgerEntry, EvidenceRecord, HarnessState } from '../src/harness/types';

function ledgerEntry(id: string, content: string): ContextLedgerEntry {
  return {
    id,
    type: 'tool_result',
    content,
    source: { kind: 'tool', ref: 'exec_command' },
    importance: 3,
    ttl: 'task',
    createdAt: Date.now(),
  };
}

describe('Context Harness evidence accounting', () => {
  it('estimates ledger evidence from the compacted stored content', () => {
    const [record] = buildEvidenceIndex({
      ledger: [ledgerEntry('large', 'x'.repeat(40_000))],
    });

    expect(record.content.length).toBeLessThanOrEqual(700);
    expect(record.tokenEstimate).toBe(estimateTokens(record.content));
    expect(record.tokenEstimate).toBeLessThan(estimateTokens('x'.repeat(40_000)));
  });

  it('charges rendered evidence lines rather than stale oversized record estimates', () => {
    const evidenceIndex: EvidenceRecord[] = Array.from({ length: 10 }, (_, index) => ({
      id: `record-${index}`,
      kind: 'tool_result' as const,
      content: `${index} ${'evidence '.repeat(1000)}`,
      source: 'ledger' as const,
      importance: 3 as const,
      createdAt: Date.now() - index,
      tokenEstimate: 10_000,
      tags: ['evidence'],
      toolName: 'read_file',
    }));
    const state: HarnessState = {
      ledger: [],
      evidenceIndex,
      rootObjective: 'retain relevant evidence',
      updatedAt: Date.now(),
    };

    const result = buildHarnessContext(state, 'gpt-4o', { evidenceBudgetRatio: 0.3 });

    expect(result.stats.includedEvidence.length).toBeGreaterThan(4);
    expect(result.stats.includedEvidence.every(item => item.tokens < 10_000)).toBe(true);
    expect(result.text).toContain('record-9');
  });

  it('projects oversized contract items with a durable reference and never slices the final prompt', () => {
    const objective = `Objective ${'semantic contract '.repeat(300)}`;
    const state: HarnessState = {
      ledger: [],
      rootObjective: objective,
      activeInstruction: objective,
      activeConstraints: Array.from(
        { length: 8 },
        (_, index) => `constraint-${index} ${'must remain atomic '.repeat(80)}`
      ),
      nonGoals: Array.from(
        { length: 8 },
        (_, index) => `non-goal-${index} ${'must not happen '.repeat(80)}`
      ),
      updatedAt: 1,
    };

    const result = buildHarnessContext(state, 'gpt-4o', { evidenceBudgetRatio: 0.01 });

    expect(result.text).toContain('[full-ref:');
    expect(result.text).not.toContain('[truncated by Context Harness]');
    expect(result.stats.overBudget).toBe(true);
    expect(result.stats.sectionManifest).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'core',
          authority: 'system',
          source: 'harness_contract',
          selected: true,
          reason: expect.stringContaining('exceeds'),
        }),
        expect.objectContaining({ name: 'instruction', selected: true }),
      ])
    );
    expect(state.rootObjective).toBe(objective);
  });

  it('references exact instruction copies while keeping their section and evidence identity', () => {
    const activeInstruction = 'Report the last result without rerunning the test.';
    const requirement: EvidenceRecord = {
      id: 'ledger:current',
      kind: 'requirement',
      content: activeInstruction,
      source: 'ledger',
      importance: 3,
      createdAt: 1,
      tokenEstimate: estimateTokens(activeInstruction),
      tags: [],
    };
    const state: HarnessState = {
      ledger: [],
      rootObjective: 'Fix the report generator.',
      activeInstruction,
      activeConstraints: [activeInstruction, activeInstruction.toLowerCase()],
      nonGoals: [activeInstruction, 'Do not alter the test.'],
      capsule: {
        ...createContextCapsule(undefined, []),
        nextAction: `Address current instruction: ${activeInstruction}`,
      },
      evidenceIndex: [
        requirement,
        { ...requirement, id: 'ledger:test', kind: 'tool_result', toolName: 'exec_command' },
      ],
      updatedAt: 1,
    };

    const result = buildHarnessContext(state, 'gpt-4o');

    expect(result.text).toContain(`Active instruction: ${activeInstruction}`);
    expect(result.text).toContain('Active constraints:\n- [same as Active instruction]');
    expect(result.text).toContain(`- ${activeInstruction.toLowerCase()}`);
    expect(result.text).toContain(
      'Non-goals:\n- [same as Active instruction]\n- Do not alter the test.'
    );
    expect(result.text).toContain('Next action: Address the active instruction above.');
    expect(result.text).toContain('- (ledger:current) [requirement] [same as Active instruction]');
    expect(result.text).toContain(
      `- (ledger:test) [tool_result] ${activeInstruction} (tool=exec_command)`
    );
    expect(result.stats.includedEvidence).toContainEqual(
      expect.objectContaining({ id: requirement.id, kind: 'requirement' })
    );
    expect(state.evidenceIndex?.[0].content).toBe(activeInstruction);
  });

  it('retains additional instructions and uses ordinary compaction for a truncated source', () => {
    const activeInstruction = 'Keep the existing case and punctuation in the report. '
      .repeat(8)
      .trim();
    const nextAction = 'Write the final report to artifacts/report.md.';
    const result = buildHarnessContext(
      {
        ledger: [],
        rootObjective: 'Fix the report generator.',
        activeInstruction,
        activeConstraints: [
          activeInstruction,
          'Keep the existing case and punctuation in the report?',
        ],
        capsule: { ...createContextCapsule(undefined, []), nextAction },
        updatedAt: 1,
      },
      'gpt-4o'
    );

    expect(result.text).toMatch(/Active instruction: .+\[full-ref:/);
    expect(result.text).toMatch(/Active constraints:\n- .+\[full-ref:/);
    expect(result.text).toContain('- Keep the existing case and punctuation in the report?');
    expect(result.text).toContain(`Next action: ${nextAction}`);
    expect(result.text).not.toContain('[same as Active instruction]');
  });
});

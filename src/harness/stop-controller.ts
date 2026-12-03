import { createStopDecision, type StopDecision } from '../framework/stop-decision';
import type { CompletionGateResult, ProgressDelta } from './types';

/**
 * Harness-owned completion boundary. It never converts a missing receipt or
 * repeated state into task completion; callers may continue or persist a pause.
 */
export class StopController {
  decideCompletion(gate: CompletionGateResult, progress: ProgressDelta): StopDecision {
    const criterionStates = (gate.criterionResults ?? []).map(item => ({
      id: item.criterionId,
      status: item.status,
    }));
    const evidenceRefs = [
      ...new Set((gate.criterionResults ?? []).flatMap(item => item.evidenceRefs)),
    ];
    if (gate.canComplete) {
      return createStopDecision({
        scope: 'request',
        status: 'completed',
        disposition: 'finish_scope',
        reason: { code: 'criteria_satisfied', message: 'All applicable criteria are satisfied.' },
        evidence: evidenceRefs.map(ref => ({
          kind: 'verification',
          source: ref,
          detail: 'Bound criterion evidence',
        })),
        nextActions: [],
        resources: {},
        criterionStates,
        progressDelta: progress,
        evidenceRefs,
        resumable: false,
      });
    }

    return createStopDecision({
      scope: 'request',
      status: 'stopped',
      disposition: 'resume_allowed',
      reason: {
        code: 'completion_gate',
        message: gate.missing.join('; ') || 'Required criterion evidence is missing.',
      },
      evidence: evidenceRefs.map(ref => ({
        kind: 'verification',
        source: ref,
        detail: 'Bound criterion evidence',
      })),
      nextActions: [
        { kind: 'continue', label: 'Run the missing verification and continue', command: '继续' },
        {
          kind: 'inspect',
          label: 'Inspect missing criterion evidence',
          command: '/harness explain',
        },
      ],
      resources: {},
      criterionStates,
      progressDelta: progress,
      evidenceRefs,
      resumable: true,
    });
  }
}

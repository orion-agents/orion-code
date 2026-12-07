import { digestRuntimeValue } from '../runtime/protocol/canonical';
import type { ExecutedToolCall } from './tool-call-orchestrator';
import { parseToolResultEnvelope } from './tool-serializer';

const REPEATS = 3;
const MAX_PERIOD = 4;

function resultFingerprint(executed: ExecutedToolCall): string | undefined {
  const { prepared, success, verification, changedFile } = executed;
  const { name } = prepared.tc.function;
  if (changedFile || name === 'process_session' || prepared.args.interactive === true) {
    return;
  }
  if (success && executed.resultTrust !== 'structured') return;
  // A settled one-shot shell command can have repeated results even when the
  // shell permission policy cannot classify its pipeline as read-only.
  if (
    success &&
    name !== 'exec_command' &&
    !verification &&
    prepared.tool?.isReadOnly?.(prepared.args) !== true
  )
    return;

  const result = parseToolResultEnvelope(executed.result);
  return digestRuntimeValue({
    name,
    args: prepared.argumentError ? prepared.tc.function.arguments : prepared.args,
    success,
    output: result.output,
    error: result.error,
    exitCode: result.metadata?.exitCode,
    verification: verification && { kind: verification.kind, passed: verification.passed },
    assertion: executed.externalAssertion?.observedValue,
    outputBytes: executed.outputBytes,
    artifact: result.artifactRef?.id,
  });
}

/** Detect a stable cycle in settled tool batches, independently from evidence accounting. */
export class ToolLoopRecovery {
  private readonly recent: string[] = [];
  private advisedCycle?: string;
  private repeatedFailuresAfterAdvice = 0;
  private assessment: 'continue' | 'advise' | 'answer' = 'continue';

  get answerOnly(): boolean {
    return this.assessment === 'answer';
  }

  get instruction(): string | undefined {
    if (this.assessment === 'continue') return;
    const feedback =
      'The same tool actions returned the same results repeatedly. Use the recorded results.';
    return this.answerOnly
      ? `${feedback} Give the user a final answer with what was verified or the concrete blocker.`
      : `${feedback} Choose a different action that can yield new information, answer, or explain what blocks progress.`;
  }

  reset(): void {
    this.recent.length = 0;
    this.advisedCycle = undefined;
    this.repeatedFailuresAfterAdvice = 0;
    this.assessment = 'continue';
  }

  observe(batch: readonly ExecutedToolCall[]): boolean {
    const fingerprints = batch.map(resultFingerprint);
    if (fingerprints.length === 0 || fingerprints.some(fingerprint => fingerprint === undefined)) {
      this.reset();
      return false;
    }

    this.recent.push(digestRuntimeValue(fingerprints.sort()));
    if (this.recent.length > MAX_PERIOD * REPEATS) this.recent.shift();

    for (let period = 1; period <= MAX_PERIOD && period * REPEATS <= this.recent.length; period++) {
      const window = this.recent.slice(-period * REPEATS);
      if (!window.every((fingerprint, index) => fingerprint === window[index % period])) continue;
      // A rotating cycle has the same members from each starting point.
      const cycle = digestRuntimeValue(window.slice(0, period).sort());
      if (this.advisedCycle !== cycle) {
        this.assessment = 'advise';
        this.advisedCycle = cycle;
        this.repeatedFailuresAfterAdvice = 0;
        return true;
      }
      // Allow another remediation attempt after a transient failure.
      if (batch.every(result => !result.success) && this.repeatedFailuresAfterAdvice++ === 0) {
        return false;
      }
      this.assessment = 'answer';
      return false;
    }

    this.advisedCycle = undefined;
    this.repeatedFailuresAfterAdvice = 0;
    this.assessment = 'continue';
    return false;
  }
}

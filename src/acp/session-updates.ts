import type {
  AgentContext,
  PromptResponse,
  SessionUpdate,
  ToolCallContent,
  ToolCallStatus,
  ToolKind,
} from '@agentclientprotocol/sdk';
import type { WorkspaceFileReview } from '../framework/tool';
import type { GoalRuntimeEvent } from '../runtime/goals/types';
import type { FirstPartyApprovalRequestV1 } from '../runtime/first-party-tool-services';
import { TOOL_OUTCOME_LABELS, toolCommandForDisplay } from '../runtime/tool-transcript-entry';
import type {
  LoopBudgetStopView,
  RuntimeToolFinishedEvent,
  RuntimeToolStartedEvent,
  TranscriptAppendEntry,
  UiEventSink,
} from '../runtime/ui-events';
import { redactTraceText } from '../services/redaction';

const ALLOW_ONCE = 'allow-once';
const MAX_TURN_REVIEW_BYTES = 512 * 1024;
type DiffUnavailable = 'expired' | 'limit';

export function acpPausedOutcome(
  reasonCode?: string,
  historicalKind?: LoopBudgetStopView['kind']
): PromptResponse {
  switch (reasonCode) {
    case 'goal_token_budget':
    case 'provider_output_limit':
      return { stopReason: 'max_tokens', _meta: { orion: { reasonCode } } };
    case 'goal_time_budget':
    case 'provider_preflight_budget':
      // ACP v1 has no elapsed-time or provider preflight stop reason.
      return { stopReason: 'refusal', _meta: { orion: { reasonCode } } };
    case 'llm_request_budget':
    case 'request_safety_limit':
    case 'budget_paused_compact_pending':
      return { stopReason: 'max_turn_requests' };
    default:
      if (historicalKind === 'llm_request_limit') return { stopReason: 'max_turn_requests' };
      return {
        stopReason: 'refusal',
        ...(reasonCode ? { _meta: { orion: { reasonCode } } } : {}),
      };
  }
}

function toolKind(name: string): ToolKind {
  switch (name) {
    case 'exec_command':
      return 'execute';
    case 'read_file':
    case 'list_files':
      return 'read';
    case 'write_file':
    case 'edit_file':
      return 'edit';
    case 'glob':
    case 'grep':
    case 'web_search':
      return 'search';
    case 'web_fetch':
      return 'fetch';
    default:
      return 'other';
  }
}

function toolTitle(name: string, command?: string): string {
  return redactTraceText(command ? name + ': ' + command : name).slice(0, 1024);
}

/** ACP's append-only text and tool updates over the shared Thread UI projection. */
export class AcpSessionUpdates implements UiEventSink {
  private readonly messages = new Map<string, { role: 'user' | 'assistant'; sent: string }>();
  private readonly tools = new Set<string>();
  private pending = Promise.resolve();
  private messageSequence = 0;
  private replaying = false;
  private muted = false;
  private readonly reviews = new Map<
    string,
    WorkspaceFileReview | { unavailable: DiffUnavailable }
  >();
  private reviewBytes = 0;
  budgetStop?: PromptResponse;

  constructor(
    private readonly sessionId: string,
    private readonly client: AgentContext,
    private readonly onWriteFailure: () => void,
    private readonly workspaceReviews = false,
    private readonly goalControls = false
  ) {}

  goalEvent(event: GoalRuntimeEvent): void {
    if (!this.goalControls) return;
    if (event.type === 'goal_updated' || event.type === 'goal_restored') {
      this.goalUpdate({ snapshot: event.goal });
    } else if (event.type === 'goal_cleared') {
      this.goalUpdate({ snapshot: null });
    }
  }

  goalUpdate(goal: Record<string, unknown>): void {
    if (!this.goalControls) return;
    this.send({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: { orion: { goal } },
    });
  }

  setReplaying(replaying: boolean): void {
    this.replaying = replaying;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  async flush(): Promise<void> {
    await this.pending;
  }

  promptAccepted(turnId: string, text: string): void {
    if (!this.workspaceReviews) return;
    this.send({
      sessionUpdate: 'user_message_chunk',
      messageId: turnId,
      content: { type: 'text', text },
      _meta: { orion: { promptAccepted: true, turnId } },
    });
  }

  retainReview(callId: string, review: WorkspaceFileReview): void {
    if (!this.workspaceReviews) return;
    if ('unavailable' in review) {
      this.reviews.set(callId, review);
      return;
    }
    const bytes = Buffer.byteLength(review.oldText ?? '') + Buffer.byteLength(review.newText);
    if (this.reviewBytes + bytes > MAX_TURN_REVIEW_BYTES) {
      this.reviews.set(callId, { unavailable: 'limit' });
      return;
    }
    this.reviewBytes += bytes;
    this.reviews.set(callId, review);
  }

  clearReviews(): void {
    this.reviews.clear();
    this.reviewBytes = 0;
  }

  append(entry: TranscriptAppendEntry): string {
    const id = 'message-' + ++this.messageSequence;
    if (!this.replaying && entry.budgetStop) {
      this.budgetStop = acpPausedOutcome(entry.budgetStop.reasonCode, entry.budgetStop.kind);
    }
    if (
      (entry.role === 'assistant' && entry.title !== 'reasoning') ||
      (entry.role === 'user' && this.replaying)
    ) {
      this.messages.set(id, { role: entry.role, sent: '' });
      this.update(id, entry);
    }
    return id;
  }

  update(id: string, patch: Partial<TranscriptAppendEntry>): void {
    const message = this.messages.get(id);
    const text = patch.content;
    // The v1 chunks used here can append but cannot rewrite already sent text.
    if (!message || !text || patch.errorLayer || !text.startsWith(message.sent)) return;
    const delta = text.slice(message.sent.length);
    if (!delta) return;
    message.sent = text;
    this.send({
      sessionUpdate: message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
      messageId: id,
      content: { type: 'text', text: delta },
    });
  }

  finalize(id: string, patch?: Partial<TranscriptAppendEntry>): void {
    if (patch) this.update(id, patch);
    this.remove(id);
  }

  remove(id: string): void {
    this.messages.delete(id);
  }

  replaceTranscript(): void {
    this.clearTranscript();
  }

  clearTranscript(): void {
    this.messages.clear();
  }

  setStatus(): void {}

  showSessionPicker(): void {}

  showEditPreview(): void {}

  setProcessing(): void {}

  toolStarted(event: RuntimeToolStartedEvent): void {
    this.beginTool(event.callId, event.name, event.command);
  }

  toolRunning(callId: string, name: string, command: unknown): void {
    if (!this.tools.has(callId)) {
      this.beginTool(callId, name, toolCommandForDisplay(command), 'in_progress');
      return;
    }
    this.send({ sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'in_progress' });
  }

  toolFinished(event: RuntimeToolFinishedEvent): void {
    this.tools.delete(event.callId);
    const review = this.reviews.get(event.callId);
    this.reviews.delete(event.callId);
    const text = redactTraceText(
      [event.outcome ? TOOL_OUTCOME_LABELS[event.outcome] : '', event.error || event.summary || '']
        .filter(Boolean)
        .join(': ')
    ).slice(0, 2048);
    const content: ToolCallContent[] = [];
    if (text) content.push({ type: 'content', content: { type: 'text', text } });
    const diff = event.success && review && 'path' in review ? review : undefined;
    if (diff) content.push({ type: 'diff', ...diff });
    const diffUnavailable =
      event.success && review && 'unavailable' in review
        ? review.unavailable
        : this.workspaceReviews && this.replaying && event.workspaceWrite
          ? 'expired'
          : undefined;
    this.send({
      sessionUpdate: 'tool_call_update',
      toolCallId: event.callId,
      status: event.success ? 'completed' : 'failed',
      ...(event.verification || diffUnavailable || event.outcome
        ? {
            _meta: {
              orion: {
                verification: event.verification,
                diffUnavailable,
                toolOutcome: event.outcome,
              },
            },
          }
        : {}),
      ...(content.length > 0 ? { content } : {}),
      ...(diff ? { locations: [{ path: diff.path }] } : {}),
    });
  }

  async confirm(request: FirstPartyApprovalRequestV1): Promise<boolean> {
    const { invocationId, abortSignal } = request;
    if (!invocationId || abortSignal?.aborted) return false;

    const command = toolCommandForDisplay(request.args.command);
    const reason = redactTraceText(request.reason ?? '').slice(0, 512);
    this.beginTool(invocationId, request.name, command);
    try {
      await this.flush();
      if (abortSignal?.aborted) return false;
      const { outcome } = await this.client.request(
        'session/request_permission',
        {
          sessionId: this.sessionId,
          toolCall: {
            toolCallId: invocationId,
            title: toolTitle(request.name, command),
            kind: toolKind(request.name),
            status: 'pending',
            ...(reason
              ? { content: [{ type: 'content', content: { type: 'text', text: reason } }] }
              : {}),
          },
          options: [
            { optionId: ALLOW_ONCE, name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
        { cancellationSignal: abortSignal, stopWaitingOnCancel: true }
      );
      const approved =
        !abortSignal?.aborted && outcome.outcome === 'selected' && outcome.optionId === ALLOW_ONCE;
      if (approved && !this.workspaceReviews) {
        this.send({
          sessionUpdate: 'tool_call_update',
          toolCallId: invocationId,
          status: 'in_progress',
        });
      }
      return approved;
    } catch {
      return false;
    }
  }

  private beginTool(
    callId: string,
    name: string,
    command: string | undefined,
    status: ToolCallStatus = 'pending'
  ): void {
    if (this.tools.has(callId)) return;
    this.tools.add(callId);
    this.send({
      sessionUpdate: 'tool_call',
      toolCallId: callId,
      title: toolTitle(name, command),
      kind: toolKind(name),
      status,
    });
  }

  private send(update: SessionUpdate): void {
    if (this.muted) return;
    this.pending = this.pending.then(() =>
      this.client.notify('session/update', { sessionId: this.sessionId, update })
    );
    void this.pending.catch(this.onWriteFailure);
  }
}

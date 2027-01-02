import type { StopDecision } from '../framework/stop-decision';
import { projectProcessMetadata, type ProcessToolMetadata } from '../framework/tool-serializer';
import {
  verificationToolStatus,
  type VerificationToolStatus,
} from '../framework/verification-command';
import type { RuntimeEventEnvelopeV1 } from '../runtime/protocol/runtime-protocol-v1';
import type { ThreadRuntimeV1 } from '../runtime/thread-runtime';
import type { ToolInvocationReceiptV1 } from '../runtime/tool-gateway';
import { validateDurableToolInvocationReceiptV1 } from '../runtime/tool-receipt-validator';
import { isToolTranscriptItem } from '../runtime/tool-transcript-entry';
import { parseTurnCommitV1 } from '../runtime/turn-commit';
import type { ToolPermissionRequest } from '../runtime/ui-events';
import { redactTraceText } from '../services/redaction';

const EXIT_CODES = {
  completed: 0,
  failed: 1,
  incomplete: 2,
  approval_required: 3,
  cancelled: 130,
} as const;

export interface PrintOutcome {
  status: keyof typeof EXIT_CODES;
  reasonCode: string;
  reasonMessage?: string;
  resumable: boolean;
  metrics?: { llmRequests: number; toolCalls: number };
}

interface PrintItem {
  role?: 'assistant';
  tool?: string;
  receiptDigest?: string;
  shellReceiptEvent?: RuntimeEventEnvelopeV1;
}

type ShellToolMetadata = Partial<ProcessToolMetadata> & { timedOut?: true };

type PrintEvent =
  | { type: 'thread.ready'; resumed: boolean }
  | { type: 'turn.started'; mode: string }
  | { type: 'item.started'; itemId: string; role: 'assistant' }
  | { type: 'item.delta'; itemId: string; delta: string }
  | { type: 'item.completed'; itemId: string; content?: string }
  | { type: 'tool.started'; itemId: string; name: string }
  | ({
      type: 'tool.finished';
      itemId: string;
      name: string;
      status: 'completed' | 'failed' | 'interrupted' | 'indeterminate';
      receiptDigest?: string;
      verification?: VerificationToolStatus;
    } & ShellToolMetadata)
  | { type: 'approval.requested'; requestId: string; name: string }
  | { type: 'output'; content: string }
  | ({ type: 'result'; exitCode: number } & PrintOutcome);

function decisionOutcome(decision: StopDecision): PrintOutcome {
  const { status, disposition, reason, resumable, resources } = decision;
  const llmRequests = resources.llmRequests?.used;
  const toolCalls = resources.toolCalls?.used;
  return {
    status:
      status === 'stopped' ||
      status === 'blocked' ||
      reason.code === 'budget_exhausted_without_progress'
        ? 'incomplete'
        : status,
    reasonCode: reason.code,
    ...(status === 'completed' ? {} : { reasonMessage: redactTraceText(reason.message) }),
    resumable: resumable ?? (status === 'stopped' || disposition === 'resume_allowed'),
    ...(llmRequests === undefined || toolCalls === undefined
      ? {}
      : { metrics: { llmRequests, toolCalls } }),
  };
}

/** Versioned shell protocol. Internal receipts, tool arguments and reasoning stay in Runtime. */
export class PrintEventStreamV1 {
  private sessionId: string | null = null;
  private threadId: string | null = null;
  private turnId: string | null = null;
  private sequence = 0;
  private readonly items = new Map<string, PrintItem>();
  private committedOutcome?: PrintOutcome;
  private terminalOutcome?: PrintOutcome;
  private lastAssistantReply?: string;
  private committedReply?: string;
  private approvalRequired = false;
  private projectionFailed = false;
  private exitCode?: number;

  constructor(
    private readonly writeLine?: (line: string) => void,
    private readonly captureFinalReply = false
  ) {}

  attach(thread: ThreadRuntimeV1, sessionId: string, resumed: boolean): () => void {
    if (this.threadId !== thread.threadId) {
      this.sessionId = sessionId;
      this.threadId = thread.threadId;
      this.turnId = null;
      this.items.clear();
      this.committedOutcome = undefined;
      this.terminalOutcome = undefined;
      this.lastAssistantReply = undefined;
      this.committedReply = undefined;
      this.emit({ type: 'thread.ready', resumed });
    }
    return thread.observeLiveEvents(events => {
      try {
        for (const event of events) this.project(event);
      } catch {
        this.projectionFailed = true;
      }
    });
  }

  output(content: string): void {
    if (content.trim()) this.emit({ type: 'output', content });
  }

  approval(request: ToolPermissionRequest): void {
    this.approvalRequired = true;
    this.emit({ type: 'approval.requested', requestId: request.id, name: request.name });
  }

  finalReply(): string | undefined {
    return this.terminalOutcome?.status === 'completed' ? this.committedReply : undefined;
  }

  resolveOutcome(fallback: PrintOutcome, forced = false): PrintOutcome {
    if (forced) return fallback;
    if (this.approvalRequired) {
      return { status: 'approval_required', reasonCode: 'approval_required', resumable: true };
    }
    if (this.projectionFailed) {
      return { status: 'failed', reasonCode: 'event_projection_failed', resumable: false };
    }
    return this.terminalOutcome ?? fallback;
  }

  /** Terminate an invocation once, after all live events have drained. */
  finish(fallback: PrintOutcome, forced = false): number {
    if (this.exitCode !== undefined) return this.exitCode;
    const outcome = this.resolveOutcome(fallback, forced);
    const exitCode = EXIT_CODES[outcome.status];
    const committed = this.committedOutcome;
    const metrics = committed?.metrics;
    const reasonMessage =
      outcome.reasonMessage ??
      (committed?.reasonCode === outcome.reasonCode ? committed.reasonMessage : undefined);
    this.emit({
      type: 'result',
      ...outcome,
      ...(metrics ? { metrics } : {}),
      ...(reasonMessage === undefined ? {} : { reasonMessage }),
      exitCode,
    });
    this.exitCode = exitCode;
    return exitCode;
  }

  private emit(event: PrintEvent): void {
    if (!this.writeLine || this.exitCode !== undefined) return;
    this.writeLine(
      JSON.stringify({
        schemaVersion: 1,
        sequence: ++this.sequence,
        sessionId: this.sessionId,
        threadId: this.threadId,
        turnId: this.turnId,
        ...event,
      }) + '\n'
    );
  }

  private project(event: RuntimeEventEnvelopeV1): void {
    const { payload, turnId, itemId } = event;
    if (payload.type === 'turn.started' && turnId) {
      if (payload.data.mode === 'maintenance') return;
      this.turnId = turnId;
      this.committedOutcome = undefined;
      this.terminalOutcome = undefined;
      this.lastAssistantReply = undefined;
      this.committedReply = undefined;
      this.items.clear();
      this.emit({ type: 'turn.started', mode: payload.data.mode });
      return;
    }
    if (this.turnId === null || turnId !== this.turnId) return;
    switch (payload.type) {
      case 'turn.committed': {
        const commit = parseTurnCommitV1(payload.data.receipt);
        if (commit.stopDecision) {
          this.committedOutcome = decisionOutcome(JSON.parse(commit.stopDecision) as StopDecision);
        }
        if (this.captureFinalReply && commit.terminal === 'completed') {
          this.committedReply = this.lastAssistantReply;
        }
        return;
      }
      case 'step.snapshot':
        this.lastAssistantReply = undefined;
        return;
      case 'turn.completed':
        this.terminalOutcome = this.committedOutcome ?? {
          status: 'completed',
          reasonCode: 'completed',
          resumable: false,
        };
        return;
      case 'turn.failed':
        this.committedReply = undefined;
        this.terminalOutcome = this.committedOutcome ?? {
          status: 'failed',
          reasonCode: 'runtime_failure',
          resumable: false,
        };
        return;
      case 'turn.interrupted':
        this.committedReply = undefined;
        this.terminalOutcome = this.committedOutcome ?? {
          status: 'cancelled',
          reasonCode: 'cancelled',
          resumable: true,
        };
        return;
    }
    if ((!this.writeLine && !this.captureFinalReply) || !itemId) return;
    if (payload.type === 'item.started') {
      if (payload.data.kind === 'message' && payload.data.role === 'assistant') {
        this.items.set(itemId, { role: 'assistant' });
        this.emit({ type: 'item.started', itemId, role: 'assistant' });
      } else if (isToolTranscriptItem(payload.data.kind)) {
        this.lastAssistantReply = undefined;
        const name = payload.data.name ?? payload.data.kind;
        this.items.set(itemId, { tool: name });
        this.emit({ type: 'tool.started', itemId, name });
      }
      return;
    }
    const item = this.items.get(itemId);
    if (!item) return;
    if (payload.type === 'item.delta' && item.role && payload.data.channel !== 'reasoning') {
      this.emit({ type: 'item.delta', itemId, delta: payload.data.delta });
    } else if (payload.type === 'tool.receipt' && item.tool) {
      item.receiptDigest = payload.data.receiptDigest;
      if (item.tool === 'exec_command' || item.tool === 'process_session') {
        item.shellReceiptEvent = event;
      }
    } else if (
      payload.type === 'item.completed' ||
      payload.type === 'item.failed' ||
      payload.type === 'item.interrupted' ||
      payload.type === 'item.indeterminate'
    ) {
      if (item.tool) {
        const status = {
          'item.completed': 'completed',
          'item.failed': 'failed',
          'item.interrupted': 'interrupted',
          'item.indeterminate': 'indeterminate',
        } as const;
        const receipt = readToolReceipt(item, itemId, event);
        const verification =
          receipt?.toolName === 'exec_command' && receipt.terminalPhase === 'execute'
            ? verificationToolStatus(receipt.result.metadata?.verification)
            : undefined;
        this.emit({
          type: 'tool.finished',
          itemId,
          name: item.tool,
          status: status[payload.type],
          ...(item.receiptDigest ? { receiptDigest: item.receiptDigest } : {}),
          ...readShellMetadata(receipt),
          ...(verification && { verification }),
        });
      } else if (payload.type === 'item.completed') {
        if (this.captureFinalReply) this.lastAssistantReply = payload.data.content;
        this.emit({ type: 'item.completed', itemId, content: payload.data.content });
      }
      this.items.delete(itemId);
    }
  }
}

function readToolReceipt(
  item: PrintItem,
  itemId: string,
  event: RuntimeEventEnvelopeV1
): ToolInvocationReceiptV1 | undefined {
  if (!item.tool || !item.shellReceiptEvent) return undefined;
  try {
    return validateDurableToolInvocationReceiptV1({
      item: { itemId, toolName: item.tool },
      terminalEvent: event,
      factEvent: item.shellReceiptEvent,
    });
  } catch {
    return undefined;
  }
}

function readShellMetadata(
  receipt: ToolInvocationReceiptV1 | undefined
): ShellToolMetadata | undefined {
  if (receipt) {
    const metadata = receipt.result.metadata;
    const processMetadata = projectProcessMetadata(metadata);
    if (processMetadata) return processMetadata;

    if (
      receipt.toolName !== 'exec_command' ||
      receipt.terminalPhase !== 'execute' ||
      (receipt.terminal !== 'completed' && receipt.terminal !== 'failed') ||
      metadata?.processId !== undefined
    ) {
      return undefined;
    }
    if (receipt.terminal === 'failed' && metadata?.timedOut === true) {
      return { timedOut: true };
    }
    const exitCode = metadata?.exitCode;
    return typeof exitCode === 'number' && Number.isSafeInteger(exitCode)
      ? { exitCode }
      : undefined;
  }
  return undefined;
}

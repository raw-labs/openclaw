import type { AssistantHistoryMessage, AssistantMessage } from "@openclaw/llm-core";
import { collectErrorGraphCandidates } from "@openclaw/normalization-core/error-coercion";
import { resolveAgentAssistantTurnId } from "./tool-execution-context.js";
import type { AgentMessage } from "./types.js";

/** Only the current response is retained; committed history remains transcript-owned. */
type InternalAgentToolCheckpoint = {
  assistant: AssistantMessage;
  started: string[];
  terminal: string[];
};
export type InternalAgentCheckpoint =
  | { phase: "complete"; answer?: AssistantMessage }
  | { phase: "request" | "tools"; batches: InternalAgentToolCheckpoint[] };
export interface InternalAgentDurability {
  load(): Promise<InternalAgentCheckpoint | undefined>;
  commit(transition: InternalAgentTransition): Promise<void>;
  /** Restart/handoff aborts retain the last executable boundary; user Stop closes it. */
  preserveOnAbort?(reason: unknown): boolean;
}

/** Persistence failure is local failure, not a tool result or a provider failure. */
export class AgentDurabilityError extends Error {
  constructor(cause: unknown) {
    super("Could not commit the agent execution checkpoint", { cause });
    this.name = "AgentDurabilityError";
  }
}

/** Local persistence failures must never become transcript tool-result receipts. */
export function isAgentDurabilityFailure(error: unknown): boolean {
  // Walk causal data, not user-supplied diagnostic getters or array iterators.
  const candidates = collectErrorGraphCandidates(error, (candidate) => {
    try {
      const cause = Object.getOwnPropertyDescriptor(candidate, "cause")?.value;
      const errors: unknown = Object.getOwnPropertyDescriptor(candidate, "errors")?.value;
      return Array.isArray(errors)
        ? [
            cause,
            ...Object.keys(errors)
              .filter((key) => /^(0|[1-9][0-9]*)$/.test(key))
              .map((key) => Object.getOwnPropertyDescriptor(errors, key)?.value),
          ]
        : [cause];
    } catch {
      return [];
    }
  });
  return candidates.some((candidate) => {
    try {
      return candidate instanceof AgentDurabilityError;
    } catch {
      return false;
    }
  });
}

/** Establish the replacement run's identity before any recovery work can await. */
export async function adoptAgentCheckpoint(
  journal: InternalAgentDurability,
): Promise<InternalAgentCheckpoint | undefined> {
  try {
    const saved = await journal.load();
    if (saved) {
      await journal.commit({ kind: "adopt" });
    }
    return saved;
  } catch (error) {
    throw new AgentDurabilityError(error);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function assistant(value: unknown): value is AssistantMessage {
  if (!record(value) || value.role !== "assistant" || !Array.isArray(value.content)) {
    return false;
  }
  return (
    typeof value.api === "string" &&
    typeof value.provider === "string" &&
    typeof value.model === "string" &&
    typeof value.timestamp === "number" &&
    ["stop", "length", "toolUse", "error", "aborted"].includes(String(value.stopReason)) &&
    record(value.usage) &&
    value.content.every(
      (part) =>
        record(part) &&
        ((part.type === "text" && typeof part.text === "string") ||
          (part.type === "thinking" && typeof part.thinking === "string") ||
          (part.type === "toolCall" &&
            typeof part.id === "string" &&
            typeof part.name === "string" &&
            record(part.arguments))),
    )
  );
}
function isLiveAssistant(message: AssistantHistoryMessage): message is AssistantMessage {
  return message.usage.cost !== undefined;
}
/** Incremental loop facts; the transcript adapter owns encoding and payload storage. */
export type InternalAgentTransition =
  | { kind: "request" }
  | { kind: "adopt" }
  | { kind: "response"; assistant: AssistantMessage }
  | { kind: "start" | "terminal"; batch: number; callId: string }
  | { kind: "complete" };

export function parseInternalAgentTransition(value: unknown): InternalAgentTransition {
  if (record(value)) {
    if (value.kind === "request" || value.kind === "complete" || value.kind === "adopt") {
      return { kind: value.kind };
    }
    if (value.kind === "response" && assistant(value.assistant)) {
      return { kind: "response", assistant: value.assistant };
    }
    if (
      (value.kind === "start" || value.kind === "terminal") &&
      Number.isSafeInteger(value.batch) &&
      typeof value.batch === "number" &&
      value.batch >= 0 &&
      typeof value.callId === "string"
    ) {
      return { kind: value.kind, batch: value.batch, callId: value.callId };
    }
  }
  throw new Error("Unsupported or malformed agent execution transition");
}

/** Replay one committed fact. No snapshot serialization or historical payload copying. */
export function applyInternalAgentTransition(
  state: InternalAgentCheckpoint | undefined,
  event: InternalAgentTransition,
): InternalAgentCheckpoint {
  if (event.kind === "request") {
    return { phase: "request", batches: [] };
  }
  if (!state) {
    throw new Error("Missing native execution request boundary");
  }
  if (event.kind === "adopt") {
    return state;
  }
  if (event.kind === "complete") {
    const answer = state.phase === "complete" ? state.answer : state.batches.at(-1)?.assistant;
    return { phase: "complete", ...(answer ? { answer } : {}) };
  }
  if (state.phase === "complete") {
    throw new Error("Transition after native execution completion");
  }
  if (event.kind === "response") {
    state.batches.push({ assistant: event.assistant, started: [], terminal: [] });
    state.phase = "tools";
  } else {
    const batch = state.batches[event.batch];
    if (
      !batch ||
      !batch.assistant.content.some((p) => p.type === "toolCall" && p.id === event.callId)
    ) {
      throw new Error("Invalid native execution call reference");
    }
    const ids = event.kind === "start" ? batch.started : batch.terminal;
    if (!ids.includes(event.callId)) {
      ids.push(event.callId);
    }
  }
  return state;
}

/** Match a fragment, not just a provider call ID (which may be reused next response). */
export function sameDurableAssistant(left: AgentMessage, right: AssistantMessage): boolean {
  if (left.role !== "assistant") {
    return false;
  }
  const leftTurn = resolveAgentAssistantTurnId(left);
  const rightTurn = resolveAgentAssistantTurnId(right);
  if (leftTurn || rightTurn) {
    if (leftTurn !== rightTurn) {
      return false;
    }
  } else if (
    left.timestamp !== right.timestamp ||
    left.api !== right.api ||
    left.provider !== right.provider ||
    left.model !== right.model
  ) {
    return false;
  }
  // Replay sanitization may remove thinking signatures, usage and provider metadata.
  // Async fragments share a turn ID, but have different ordered call IDs/text.
  const identity = (message: AssistantHistoryMessage) =>
    message.content.flatMap((part) =>
      part.type === "toolCall"
        ? [["toolCall", part.id, part.name]]
        : part.type === "text"
          ? [["text", part.text]]
          : [],
    );
  return JSON.stringify(identity(left)) === JSON.stringify(identity(right));
}

export class AgentDurableCursor {
  private checkpoint: InternalAgentCheckpoint | undefined;
  private pending: Promise<void> = Promise.resolve();
  constructor(private readonly journal: InternalAgentDurability) {}

  async load(saved?: InternalAgentCheckpoint): Promise<InternalAgentCheckpoint | undefined> {
    try {
      const checkpoint = saved ?? (await adoptAgentCheckpoint(this.journal));
      this.checkpoint = checkpoint ? structuredClone(checkpoint) : undefined;
      return checkpoint;
    } catch (error) {
      throw error instanceof AgentDurabilityError ? error : new AgentDurabilityError(error);
    }
  }

  private update(change: () => InternalAgentTransition | undefined): Promise<void> {
    const next = this.pending.then(async () => {
      const event = change();
      if (!event) {
        return undefined;
      }
      if (!this.checkpoint && event.kind !== "request") {
        await this.journal.commit({ kind: "request" });
        this.checkpoint = { phase: "request", batches: [] };
      }
      // Await durability before changing local execution position or admitting effects.
      await this.journal.commit(event);
      this.checkpoint = applyInternalAgentTransition(this.checkpoint, event);
      return undefined;
    });
    this.pending = next.catch((error: unknown) => {
      throw error instanceof AgentDurabilityError ? error : new AgentDurabilityError(error);
    });
    return this.pending;
  }

  request(): Promise<void> {
    return this.update(() => ({ kind: "request" }));
  }
  response(message: AssistantHistoryMessage): Promise<void> {
    if (!isLiveAssistant(message)) {
      return Promise.reject(
        new AgentDurabilityError(
          new Error("Execution checkpoints require a live assistant response"),
        ),
      );
    }
    return this.update(() => {
      if (this.checkpoint?.phase === "complete") {
        return undefined;
      }
      if (
        this.checkpoint?.batches.some((entry) => sameDurableAssistant(entry.assistant, message))
      ) {
        return undefined;
      }
      return { kind: "response", assistant: structuredClone(message) };
    });
  }
  intent(message: AssistantMessage, callId: string): Promise<void> {
    return this.update(() => {
      if (!this.checkpoint || this.checkpoint.phase === "complete") {
        throw new Error("Cannot execute tools without a live checkpoint");
      }
      const batch = this.checkpoint.batches.findIndex((item) =>
        sameDurableAssistant(item.assistant, message),
      );
      if (batch < 0) {
        throw new Error("Tool execution has no committed assistant checkpoint");
      }
      if (this.checkpoint.batches[batch]?.started.includes(callId)) {
        return undefined;
      }
      return { kind: "start", batch, callId };
    });
  }
  terminal(message: AssistantMessage, callId: string): Promise<void> {
    return this.update(() => {
      if (!this.checkpoint || this.checkpoint.phase === "complete") {
        return undefined;
      }
      const batch = this.checkpoint.batches.findIndex((item) =>
        sameDurableAssistant(item.assistant, message),
      );
      if (batch < 0 || this.checkpoint.batches[batch]?.terminal.includes(callId)) {
        return undefined;
      }
      return { kind: "terminal", batch, callId };
    });
  }
  complete(): Promise<void> {
    return this.update(() => ({ kind: "complete" }));
  }
}

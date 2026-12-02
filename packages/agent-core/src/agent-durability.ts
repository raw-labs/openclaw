import type { AssistantHistoryMessage, AssistantMessage } from "@openclaw/llm-core";
import { resolveAgentAssistantTurnId } from "./tool-execution-context.js";
import type { AgentMessage } from "./types.js";

/** Only the current response is retained; committed history remains transcript-owned. */
export type InternalAgentToolCheckpoint = {
  assistant: AssistantMessage;
  started: string[];
  terminal: string[];
};
export type InternalAgentCheckpoint =
  | { version: 1; phase: "complete"; answer?: AssistantMessage }
  | { version: 1; phase: "request" | "tools"; batches: InternalAgentToolCheckpoint[] };
export interface InternalAgentDurability {
  load(): Promise<InternalAgentCheckpoint | undefined>;
  commit(checkpoint: InternalAgentCheckpoint): Promise<void>;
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

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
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
function batch(value: unknown): value is InternalAgentToolCheckpoint {
  return (
    record(value) && assistant(value.assistant) && strings(value.started) && strings(value.terminal)
  );
}

/** Decode persisted internal data once at the transcript adapter's read boundary. */
export function parseInternalAgentCheckpoint(value: unknown): InternalAgentCheckpoint {
  if (record(value) && value.version === 1) {
    if (value.phase === "complete" && (value.answer === undefined || assistant(value.answer))) {
      return { version: 1, phase: "complete", ...(value.answer ? { answer: value.answer } : {}) };
    }
    if (
      (value.phase === "request" || value.phase === "tools") &&
      Array.isArray(value.batches) &&
      value.batches.every(batch)
    ) {
      return { version: 1, phase: value.phase, batches: value.batches };
    }
  }
  throw new Error("Unsupported or malformed agent execution checkpoint");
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
  private checkpoint: InternalAgentCheckpoint = { version: 1, phase: "request", batches: [] };
  private pending: Promise<void> = Promise.resolve();
  constructor(private readonly journal: InternalAgentDurability) {}

  async load(): Promise<InternalAgentCheckpoint | undefined> {
    try {
      const saved = await this.journal.load();
      if (saved) {
        // The transcript owns and may freeze decoded entries. Recovery mutations
        // belong to this cursor, never to the borrowed historical record.
        this.checkpoint = structuredClone(saved);
      }
      return saved;
    } catch (error) {
      throw new AgentDurabilityError(error);
    }
  }

  private update(change: () => void): Promise<void> {
    const next = this.pending.then(async () => {
      change();
      const snapshot = structuredClone(this.checkpoint);
      // Fail before admitting another effect rather than truncate executable arguments.
      if (Buffer.byteLength(JSON.stringify(snapshot)) > 8 * 1024 * 1024) {
        throw new Error("Current agent execution checkpoint exceeds 8 MiB");
      }
      await this.journal.commit(snapshot);
    });
    this.pending = next.catch((error: unknown) => {
      throw error instanceof AgentDurabilityError ? error : new AgentDurabilityError(error);
    });
    return this.pending;
  }

  request(): Promise<void> {
    return this.update(() => {
      this.checkpoint = { version: 1, phase: "request", batches: [] };
    });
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
      if (this.checkpoint.phase !== "complete") {
        if (
          !this.checkpoint.batches.some((entry) => sameDurableAssistant(entry.assistant, message))
        ) {
          this.checkpoint.batches.push({
            assistant: structuredClone(message),
            started: [],
            terminal: [],
          });
        }
        this.checkpoint.phase = "tools";
      }
    });
  }
  intent(message: AssistantMessage, callId: string): Promise<void> {
    return this.update(() => {
      if (this.checkpoint.phase === "complete") {
        throw new Error("Cannot execute tools after agent completion");
      }
      const entry = this.checkpoint.batches.find((item) =>
        sameDurableAssistant(item.assistant, message),
      );
      if (!entry) {
        throw new Error("Tool execution has no committed assistant checkpoint");
      }
      if (!entry.started.includes(callId)) {
        entry.started.push(callId);
      }
    });
  }
  terminal(message: AssistantMessage, callId: string): Promise<void> {
    return this.update(() => {
      if (this.checkpoint.phase !== "complete") {
        const entry = this.checkpoint.batches.find((item) =>
          sameDurableAssistant(item.assistant, message),
        );
        if (entry && !entry.terminal.includes(callId)) {
          entry.terminal.push(callId);
        }
      }
    });
  }
  complete(): Promise<void> {
    return this.update(() => {
      const answer =
        this.checkpoint.phase === "complete"
          ? this.checkpoint.answer
          : this.checkpoint.batches.at(-1)?.assistant;
      this.checkpoint = { version: 1, phase: "complete", ...(answer ? { answer } : {}) };
    });
  }
}

import type { AssistantMessage } from "@openclaw/llm-core";
import { type InternalAgentCheckpoint, sameDurableAssistant } from "./agent-durability.js";
import {
  emitToolResultMessage,
  type AgentEventSink,
  type ExecutedToolCallBatch,
} from "./agent-stream-response.js";
import {
  classifyToolUseResultPairing,
  isSyntheticMissingToolResult,
} from "./harness/session/tool-result-pairing.js";
import type { AgentContext, AgentMessage, AgentToolCall } from "./types.js";

/** Publish an already-committed assistant to consumers without appending it again. */
export async function emitRecoveredAssistant(
  answer: AssistantMessage,
  persisted: AgentMessage | undefined,
  emit: AgentEventSink,
): Promise<AssistantMessage> {
  const message = structuredClone(
    persisted?.role === "assistant" ? { ...answer, ...persisted, usage: answer.usage } : answer,
  );
  await emit({ type: "message_start", message });
  await emit({ type: "message_end", message, ...(persisted ? { recovered: true as const } : {}) });
  return message;
}

export type RecoveredDurableRound = { message: AssistantMessage; batches: ExecutedToolCallBatch[] };

/** Recover known receipts and uncertain effects before issuing another provider request. */
export async function recoverDurableRound(
  checkpoint: Exclude<InternalAgentCheckpoint, { phase: "complete" }>,
  context: AgentContext,
  emit: AgentEventSink,
  newMessages: AgentMessage[],
  executePending: (
    message: AssistantMessage,
    calls: AgentToolCall[],
    hasReceipts: boolean,
  ) => Promise<ExecutedToolCallBatch>,
): Promise<RecoveredDurableRound | undefined> {
  const batches: ExecutedToolCallBatch[] = [];
  let message: AssistantMessage | undefined;
  for (const [batchIndex, saved] of checkpoint.batches.entries()) {
    message = saved.assistant;
    let index = context.messages.findLastIndex((item) =>
      sameDurableAssistant(item, saved.assistant),
    );
    if (index < 0) {
      await emit({ type: "message_start", message });
      await emit({ type: "message_end", message });
      index = context.messages.push(message) - 1;
      newMessages.push(message);
    } else if (
      batchIndex === checkpoint.batches.length - 1 &&
      !message.content.some((part) => part.type === "toolCall")
    ) {
      message = await emitRecoveredAssistant(message, context.messages[index], emit);
    }
    const calls = message.content.filter((part): part is AgentToolCall => part.type === "toolCall");
    // History repair is a provider-pairing projection, not evidence that an effect ran.
    // Use the canonical occurrence owner so reused IDs in later responses cannot
    // settle this response's calls. It also handles displaced async result rows.
    const frame = classifyToolUseResultPairing(context.messages).find(
      (item) => item.startIndex === index,
    );
    const receipts =
      frame?.occurrences.flatMap((occurrence) =>
        occurrence.result && !isSyntheticMissingToolResult(occurrence.result)
          ? [occurrence.result]
          : [],
      ) ?? [];
    if (frame) {
      context.messages = context.messages.filter(
        (item, position) =>
          !(
            position > frame.startIndex &&
            position < frame.endIndex &&
            item.role === "toolResult" &&
            isSyntheticMissingToolResult(item) &&
            calls.some((call) => call.id === item.toolCallId)
          ),
      );
    }
    const terminalToolCallIds = receipts
      .filter((result) => saved.terminal.includes(result.toolCallId))
      .map((result) => result.toolCallId);
    const pending: AgentToolCall[] = [];
    for (const call of calls) {
      if (receipts.some((result) => result.toolCallId === call.id)) {
        continue;
      }
      if (!saved.started.includes(call.id)) {
        pending.push(call);
        continue;
      }
      const result = await emitToolResultMessage(
        {
          toolCall: call,
          isError: true,
          result: {
            content: [
              {
                type: "text",
                text: `Tool ${call.name} was interrupted by a restart and may have partially run. It was not repeated.`,
              },
            ],
            details: { status: "interrupted", reason: "restart", outcome: "unknown" },
          },
        },
        emit,
      );
      context.messages.push(result);
      newMessages.push(result);
      receipts.push(result);
    }
    if (receipts.length > 0) {
      batches.push({
        messages: receipts,
        terminalToolCallIds,
        terminate: terminalToolCallIds.length === receipts.length,
        steeringMessages: [],
      });
    }
    if (pending.length > 0) {
      const resumed = await executePending(message, pending, receipts.length > 0);
      context.messages.push(...resumed.messages);
      newMessages.push(...resumed.messages);
      batches.push(resumed);
      if (resumed.fatal) {
        throw resumed.fatal.error;
      }
    }
  }
  return message ? { message, batches } : undefined;
}

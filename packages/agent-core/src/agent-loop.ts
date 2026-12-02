import type { AssistantMessage, ToolResultMessage } from "@openclaw/llm-core";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import {
  AgentDurableCursor,
  type InternalAgentCheckpoint,
  sameDurableAssistant,
} from "./agent-durability.js";
import { guardToolRepeatBatch } from "./agent-loop-repeat-batch.js";
import * as runTools from "./agent-loop-run-tools.js";
import {
  commitInputMessages,
  createStreamedSteeringConfig,
  getSteeringAtCheckpoint,
} from "./agent-loop-steering.js";
import {
  prepareToolCallExecution,
  prepareResolvedToolCall,
  launchParallelToolCalls,
  type ToolPlanState,
  type FinalizedToolCallEntry,
  type ReadyPreparedToolCall,
  type StartedToolCall,
  type PreparedToolCall,
  type ExecutedToolCallOutcome,
} from "./agent-loop-tool-execution.js";
import {
  emitToolResultMessage,
  emitToolExecutionStart,
  emitToolExecutionEnd,
  streamAgentResponse,
  type AgentEventSink,
  type AsyncToolBatchScheduling,
  type ExecutedToolCallBatch,
} from "./agent-stream-response.js";
import { TranscriptNotContinuableError } from "./errors.js";
import {
  classifyToolUseResultPairing,
  isSyntheticMissingToolResult,
} from "./harness/session/tool-result-pairing.js";
import { uuidv7 } from "./harness/session/uuid.js";
import {
  getInternalBeforeRequest,
  getInternalAgentDurability,
  getInternalToolTurnInputScope,
  getInternalSteeringQueueObserver,
  type InternalBeforeRequestHook,
} from "./internal-hooks.js";
import { isOpenClawSystemUpdateMessage } from "./operator-messages.js";
import { resolveAgentReasoningOption } from "./reasoning.js";
import type { AgentCoreStreamRuntimeDeps } from "./runtime-deps.js";
import {
  combineExecutedToolBatches,
  drainToolCallGroup,
  mergeRejectedToolOutcomes,
  mergeToolExecutionFailure,
  resolveToolBatchTermination,
} from "./tool-batch-completion.js";
import {
  completeUnstartedToolCall,
  completeStartedToolCall,
  finalizeToolCallOutcome,
  finalizeExecutedToolCall,
  immediateToolCallError,
  hidesToolCallFromChannelProgress,
  type ResolvedToolCallOutcome,
  type FinalizedToolCallOutcome,
  type ImmediateToolCallOutcome,
} from "./tool-call-outcome.js";
import { captureAgentToolInputScope } from "./tool-execution-context.js";
import {
  TOOL_REPEAT_LIMIT_CODE,
  createToolRepeatState,
  createToolRepeatStopResult,
  formatToolRepeatStopMessage,
  resetToolRepeatState,
  type ToolRepeatState,
  type ToolRepeatVerdict,
} from "./tool-repeat-guard.js";
import {
  appendInterruptedTurnMessage,
  createFailureMessage,
  isTurnHandoffAbort,
} from "./turn-interruption.js";
import { createLoopTurnTaint } from "./turn-taint.js";
import type {
  AgentContext,
  AgentLoopConfig,
  AgentLoopTurnUpdate,
  AgentMessage,
  AgentToolCall,
  StreamFn,
} from "./types.js";

/** Callback used by synchronous loop runners to publish agent lifecycle events. */
export type { AgentEventSink } from "./agent-stream-response.js";

/** Run a prompt-started loop and emit events through a caller-owned sink. */
export async function runAgentLoop(
  prompts: AgentMessage[],
  context: AgentContext,
  config: AgentLoopConfig,
  sink: AgentEventSink,
  signal?: AbortSignal,
  streamFn?: StreamFn,
  runtime?: AgentCoreStreamRuntimeDeps,
  resume = false,
): Promise<AgentMessage[]> {
  const journal = getInternalAgentDurability(config);
  const durability = journal ? new AgentDurableCursor(journal) : undefined;
  const saved = resume ? await durability?.load() : undefined;
  if (resume && !saved) {
    throw new Error("No agent execution checkpoint to resume");
  }
  let emit = sink;
  const originalEmit = sink;
  if (durability) {
    emit = async (event) => {
      const preserve =
        signal?.aborted &&
        (isTurnHandoffAbort(signal) || journal?.preserveOnAbort?.(signal.reason) === true);
      if (!preserve && event.type === "message_end" && event.message.role === "assistant") {
        if (!event.message.responseId?.trim() && !event.message.turnId?.trim()) {
          event.message.turnId = uuidv7();
        }
        await durability.response(event.message);
      }
      await originalEmit(event);
      if (!preserve && event.type === "agent_end") {
        await durability.complete();
      }
    };
  }
  const newMessages: AgentMessage[] = [];
  const repeatState = config.toolRepeatState ?? createToolRepeatState();
  const state = { context: { ...context, messages: [...context.messages] } };
  const promptContext = prompts.filter(isOpenClawSystemUpdateMessage);
  const inputPrompts = prompts.filter((message) => !isOpenClawSystemUpdateMessage(message));
  await emit({ type: "agent_start" });
  await emit({ type: "turn_start" });
  if (saved?.phase === "complete") {
    const answer = saved.answer;
    if (answer && !state.context.messages.some((item) => sameDurableAssistant(item, answer))) {
      await originalEmit({ type: "message_start", message: answer });
      await originalEmit({ type: "message_end", message: answer });
    }
    await emit({ type: "agent_end", messages: saved.answer ? [saved.answer] : [] });
    return [];
  }
  await commitInputMessages(inputPrompts, state.context, config, emit, newMessages, () =>
    resetToolRepeatState(repeatState),
  );
  if (inputPrompts.length > 0 && newMessages.length === 0) {
    // A drained queue batch can be cancelled while turn_start listeners settle.
    // Close without a provider call so cancelled input cannot become an empty continuation.
    await emit({ type: "agent_end", messages: [] });
    return [];
  }
  return runLoop(
    state,
    newMessages,
    { ...config, toolRepeatState: repeatState },
    signal,
    emit,
    streamFn,
    runtime,
    promptContext,
    getInternalBeforeRequest(config),
    durability,
    saved
      ? await recoverDurableRound(
          saved,
          state.context,
          config,
          emit,
          newMessages,
          signal,
          durability,
          runtime,
        )
      : undefined,
  );
}

/** Continue an existing loop context and emit only newly produced messages. */
export async function runAgentLoopContinue(
  context: AgentContext,
  config: AgentLoopConfig,
  emit: AgentEventSink,
  signal?: AbortSignal,
  streamFn?: StreamFn,
  runtime?: AgentCoreStreamRuntimeDeps,
): Promise<AgentMessage[]> {
  const lastMessage = context.messages.at(-1);
  if (!lastMessage) {
    throw new Error("Cannot continue: no messages in context");
  }
  if (lastMessage.role === "assistant") {
    throw new TranscriptNotContinuableError(lastMessage.role);
  }
  return runAgentLoop([], context, config, emit, signal, streamFn, runtime);
}

type RecoveredDurableRound = { message: AssistantMessage; batches: ExecutedToolCallBatch[] };

/** Recover known receipts and uncertain effects before issuing another provider request. */
async function recoverDurableRound(
  checkpoint: Exclude<InternalAgentCheckpoint, { phase: "complete" }>,
  context: AgentContext,
  config: AgentLoopConfig,
  emit: AgentEventSink,
  newMessages: AgentMessage[],
  signal?: AbortSignal,
  durability?: AgentDurableCursor,
  runtime?: AgentCoreStreamRuntimeDeps,
): Promise<RecoveredDurableRound | undefined> {
  const batches: ExecutedToolCallBatch[] = [];
  let message: AssistantMessage | undefined;
  const plan: ToolPlanState = { executionStarted: false };
  for (const saved of checkpoint.batches) {
    message = saved.assistant;
    let index = context.messages.findLastIndex((item) =>
      sameDurableAssistant(item, saved.assistant),
    );
    if (index < 0) {
      await emit({ type: "message_start", message });
      await emit({ type: "message_end", message });
      index = context.messages.push(message) - 1;
      newMessages.push(message);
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
      const resumed = await executeToolCalls(
        context,
        message,
        config,
        signal,
        emit,
        config.toolRepeatState ?? createToolRepeatState(),
        plan,
        pending,
        undefined,
        receipts.length > 0,
        runtime?.isLocalError,
        durability,
      );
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

/**
 * Own one replaceable context slot so this async frame does not retain earlier
 * contexts after a next-turn hook replaces them.
 */
async function runLoop(
  state: { context: AgentContext },
  newMessages: AgentMessage[],
  initialConfig: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventSink,
  streamFn?: StreamFn,
  runtime?: AgentCoreStreamRuntimeDeps,
  initialPromptContext: AgentMessage[] = [],
  beforeRequest?: InternalBeforeRequestHook,
  durability?: AgentDurableCursor,
  initialRecovered?: RecoveredDurableRound,
): Promise<AgentMessage[]> {
  let recovered = initialRecovered;
  let config = initialConfig;
  let promptContext = initialPromptContext;
  let firstTurn = true;
  let prepareContinuation: AgentLoopTurnUpdate["prepareContinuation"];
  let turnOpen = true;
  const turnTaint = createLoopTurnTaint(state.context.messages);
  const toolRepeatState = initialConfig.toolRepeatState ?? createToolRepeatState();
  let pendingMessages: AgentMessage[] = [];
  const stopIfAborted = async (): Promise<boolean> => {
    if (!signal?.aborted) {
      return false;
    }
    if (runtime?.isLocalError?.(signal.reason)) {
      throw signal.reason;
    }
    // Persist an aborted assistant outcome so session post-processing does not
    // compact or continue from the preceding toolUse message.
    const abortedMessage = turnTaint.markAssistant(
      createFailureMessage(
        config.model,
        signal.reason instanceof Error ? signal.reason : new Error("Agent run aborted"),
        true,
      ),
    );
    newMessages.push(abortedMessage);
    if (!turnOpen) {
      await emit({ type: "turn_start" });
      turnOpen = true;
    }
    await emit({ type: "message_start", message: abortedMessage });
    await emit({ type: "message_end", message: abortedMessage });
    await emit({ type: "turn_end", message: abortedMessage, toolResults: [] });
    turnOpen = false;
    if (!isTurnHandoffAbort(signal)) {
      await appendInterruptedTurnMessage(newMessages, emit);
    }
    await emit({ type: "agent_end", messages: newMessages });
    return true;
  };

  const commitPendingMessages = () => {
    const messagesToInject = pendingMessages;
    pendingMessages = [];
    return commitInputMessages(messagesToInject, state.context, config, emit, newMessages, () => {
      turnTaint.reset();
      resetToolRepeatState(toolRepeatState);
    });
  };
  while (true) {
    let hasMoreToolCalls = firstTurn || !prepareContinuation;

    while (hasMoreToolCalls || pendingMessages.length > 0) {
      if (await stopIfAborted()) {
        return newMessages;
      }

      if (!firstTurn) {
        await emit({ type: "turn_start" });
        turnOpen = true;
      } else {
        firstTurn = false;
      }

      let injectedMessage = false;
      if (pendingMessages.length > 0) {
        injectedMessage = await commitPendingMessages();
        if (!injectedMessage && !hasMoreToolCalls) {
          // The entire drained batch was cancelled before transcript commit.
          // Re-evaluate the loop instead of issuing an empty provider continuation.
          continue;
        }
      }

      if (await stopIfAborted()) {
        return newMessages;
      }

      if (!recovered) {
        if (prepareContinuation) {
          const prepare = prepareContinuation;
          const update = runTools.keepLoaded(await prepare(state.context), state.context);
          state.context = {
            ...state.context,
            systemPrompt: update.systemPrompt,
            tools: update.tools,
          };
          if (await stopIfAborted()) {
            return newMessages;
          }
        }

        if (beforeRequest) {
          const requestMessages = await beforeRequest(signal);
          if (requestMessages?.length) {
            state.context.messages.push(...requestMessages);
            newMessages.push(...requestMessages);
          }
          if (await stopIfAborted()) {
            return newMessages;
          }
        }

        // Preparation can admit input after the previous checkpoint. Keep one drained
        // batch per request so one-at-a-time steering retains its delivery order.
        if (!injectedMessage) {
          const steering = getSteeringAtCheckpoint(config);
          pendingMessages = Array.isArray(steering) ? steering : await steering;
          await commitPendingMessages();
          if (await stopIfAborted()) {
            return newMessages;
          }
        }

        const queuedContext =
          getInternalSteeringQueueObserver(config.getSteeringMessages)?.drainContext?.() ?? [];
        if (promptContext.length > 0 || queuedContext.length > 0) {
          pendingMessages = [...promptContext, ...queuedContext];
          promptContext = [];
          await commitPendingMessages();
          if (await stopIfAborted()) {
            return newMessages;
          }
        }
      }
      const toolPlan: ToolPlanState = { executionStarted: false };
      const streamedSteering = createStreamedSteeringConfig(config);
      if (!recovered) {
        await durability?.request();
      }
      const streamed = recovered
        ? {
            ...recovered,
            executedIds: new Set(
              recovered.batches.flatMap((batch) =>
                batch.messages.map((message) => message.toolCallId),
              ),
            ),
            continuationRequired: false,
          }
        : await streamAgentResponse(
            state.context,
            turnTaint.streamConfig(config),
            signal,
            emit,
            newMessages,
            (assistantMessage, toolCalls, executionSignal, toolEmit, scheduling) =>
              executeToolCalls(
                state.context,
                assistantMessage,
                streamedSteering.config,
                executionSignal,
                toolEmit,
                toolRepeatState,
                toolPlan,
                toolCalls,
                scheduling,
                scheduling.hasUnobservedAsyncToolResults,
                runtime?.isLocalError,
                durability,
              ),
            turnTaint.markAssistant,
            streamFn,
            runtime,
          );
      recovered = undefined;
      const { message } = streamed;

      const providerFailed = message.stopReason === "error" || message.stopReason === "aborted";
      const remainingToolCalls = providerFailed
        ? []
        : message.content.filter(
            (item): item is AgentToolCall =>
              item.type === "toolCall" &&
              !streamed.executedIds.has(item.id) &&
              (message.stopReason === "toolUse" || item.async === true),
          );
      const terminalToolBatch =
        remainingToolCalls.length > 0
          ? await executeToolCalls(
              state.context,
              message,
              streamedSteering.getTerminalConfig(),
              signal,
              emit,
              toolRepeatState,
              toolPlan,
              remainingToolCalls,
              undefined,
              streamed.executedIds.size > 0,
              runtime?.isLocalError,
              durability,
            )
          : undefined;
      const batches = [...streamed.batches, ...(terminalToolBatch ? [terminalToolBatch] : [])];
      const executedToolBatch: ExecutedToolCallBatch | undefined = batches.length
        ? combineExecutedToolBatches(config, message, batches)
        : undefined;
      const toolResults = executedToolBatch?.messages ?? [];
      turnTaint.observeTools(toolResults);
      hasMoreToolCalls =
        streamed.continuationRequired ||
        (message.stopReason === "stop" &&
          message.endTurn === false &&
          !executedToolBatch?.terminate) ||
        (executedToolBatch !== undefined && !executedToolBatch.terminate);
      pendingMessages = executedToolBatch?.steeringMessages ?? [];
      for (const result of terminalToolBatch?.messages ?? []) {
        state.context.messages.push(result);
        newMessages.push(result);
      }

      try {
        await emit({ type: "turn_end", message, toolResults });
      } catch (error) {
        throw mergeToolExecutionFailure(executedToolBatch?.fatal, error).error;
      }
      turnOpen = false;
      if (executedToolBatch?.fatal) {
        throw executedToolBatch.fatal.error;
      }
      if (message.stopReason === "aborted" && (!executedToolBatch?.repeatStop || signal?.aborted)) {
        if (signal?.aborted && runtime?.isLocalError?.(signal.reason)) {
          throw signal.reason;
        }
        if (signal?.aborted && !isTurnHandoffAbort(signal)) {
          await appendInterruptedTurnMessage(newMessages, emit);
        }
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }
      if (await stopIfAborted()) {
        return newMessages;
      }
      if (executedToolBatch?.repeatStop) {
        const reason = formatToolRepeatStopMessage(executedToolBatch.repeatStop);
        const terminalMessage = {
          ...createFailureMessage(config.model, new Error(reason), false),
          errorCode: TOOL_REPEAT_LIMIT_CODE,
          content: [{ type: "text" as const, text: reason }],
        };
        state.context.messages.push(terminalMessage);
        newMessages.push(terminalMessage);
        await emit({ type: "turn_start" });
        turnOpen = true;
        await emit({ type: "message_start", message: terminalMessage });
        await emit({ type: "message_end", message: terminalMessage });
        await emit({ type: "turn_end", message: terminalMessage, toolResults: [] });
        turnOpen = false;
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }

      if (providerFailed) {
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }

      const nextTurnSnapshot = await config.prepareNextTurn?.({
        message,
        toolResults,
        context: state.context,
        newMessages,
      });
      prepareContinuation = nextTurnSnapshot?.prepareContinuation;
      if (nextTurnSnapshot) {
        state.context = runTools.keepLoaded(nextTurnSnapshot.context, state.context);
        const nextModel = nextTurnSnapshot.model ?? config.model;
        const nextThinkingLevel = nextTurnSnapshot.thinkingLevel ?? config.thinkingLevel;
        const shouldResolveReasoning =
          nextTurnSnapshot.thinkingLevel !== undefined ||
          (nextTurnSnapshot.model !== undefined && nextThinkingLevel !== undefined);
        const nextReasoning =
          shouldResolveReasoning && nextThinkingLevel !== undefined
            ? resolveAgentReasoningOption(nextModel, nextThinkingLevel)
            : config.reasoning;
        config = Object.assign({}, config, {
          model: nextModel,
          thinkingLevel: nextThinkingLevel,
          reasoning: nextReasoning,
        });
      }
      if (await stopIfAborted()) {
        return newMessages;
      }

      if (pendingMessages.length === 0) {
        if (
          !nextTurnSnapshot?.stop &&
          (await config.shouldStopAfterTurn?.({
            message,
            toolResults,
            context: state.context,
            newMessages,
          }))
        ) {
          await emit({ type: "agent_end", messages: newMessages });
          return newMessages;
        }

        const steering = getSteeringAtCheckpoint(config);
        pendingMessages = Array.isArray(steering) ? steering : await steering;
      }
      if (await stopIfAborted()) {
        return newMessages;
      }
      if (nextTurnSnapshot?.stop) {
        // The old owner is about to close; commit accepted steering before re-admission.
        await commitPendingMessages();
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }
    }

    pendingMessages = (await config.getFollowUpMessages?.()) || [];
    if (pendingMessages.length === 0) {
      // Recheck after the awaited follow-up drain so agent_end cannot strand an accepted steer.
      const finalSteering = getSteeringAtCheckpoint(config);
      pendingMessages = Array.isArray(finalSteering) ? finalSteering : await finalSteering;
    }
    if (pendingMessages.length === 0) {
      break;
    }
  }

  await emit({ type: "agent_end", messages: newMessages });
  return newMessages;
}

async function executeToolCalls(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventSink,
  toolRepeatState: ToolRepeatState,
  toolPlan: ToolPlanState,
  toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall"),
  scheduling?: AsyncToolBatchScheduling,
  hasUnobservedAsyncToolResults = false,
  isLocalError?: AgentCoreStreamRuntimeDeps["isLocalError"],
  durability?: AgentDurableCursor,
): Promise<ExecutedToolCallBatch> {
  if (config.completesToolTurn) {
    const inputScope = getInternalToolTurnInputScope(config.completesToolTurn);
    for (const toolCall of toolCalls) {
      captureAgentToolInputScope({ assistantMessage, toolCall }, inputScope);
    }
  }
  const batch: ToolBatchContext = {
    currentContext,
    assistantMessage,
    config,
    signal,
    emit,
    durability,
    resolved: new Map(),
    onParallelStarted: scheduling?.onParallelStarted,
    onTerminalLoop: scheduling?.onTerminalLoop,
    hasUnobservedAsyncToolResults,
    isLocalError,
    toolPlan,
    waitForPrevious: scheduling?.waitForPrevious,
  };
  if (config.toolRepeatGuard !== false) {
    const stopped = await guardToolRepeatBatch(
      batch,
      toolCalls,
      toolRepeatState,
      resolveToolCallTool,
    );
    if (stopped) {
      return stopped;
    }
  }
  let hasSequentialToolCall = false;
  if (config.toolExecution !== "sequential") {
    for (const toolCall of toolCalls) {
      if (signal?.aborted) {
        break;
      }
      const resolution = await resolveToolCallTool(batch, toolCall);
      if (resolution.kind === "resolved" && resolution.tool?.executionMode === "sequential") {
        hasSequentialToolCall = true;
        break;
      }
    }
  }
  const sequential = config.toolExecution === "sequential" || hasSequentialToolCall;
  if (sequential && scheduling) {
    await scheduling.waitForPrevious();
  }
  return executeToolCallGroups(batch, toolCalls, sequential);
}

export type ToolBatchContext = {
  currentContext: AgentContext;
  assistantMessage: AssistantMessage;
  config: AgentLoopConfig;
  signal: AbortSignal | undefined;
  emit: AgentEventSink;
  resolved: Map<AgentToolCall, ResolvedToolCallOutcome>;
  repeatNotes?: ToolRepeatVerdict[];
  repeatBlocks?: Map<AgentToolCall, ToolRepeatVerdict>;
  onParallelStarted?: () => void;
  onTerminalLoop?: () => void;
  hasUnobservedAsyncToolResults: boolean;
  toolPlan: ToolPlanState;
  durability?: AgentDurableCursor;
  waitForPrevious?: () => Promise<void>;
  isLocalError?: AgentCoreStreamRuntimeDeps["isLocalError"];
};

async function executeToolCallGroups(
  batch: ToolBatchContext,
  toolCalls: AgentToolCall[],
  sequential: boolean,
): Promise<ExecutedToolCallBatch> {
  const finalizedCalls: FinalizedToolCallOutcome[] = [];
  const messages: ToolResultMessage[] = [];
  let steeringMessages: AgentMessage[] = [];
  let cursor = 0;
  let fatal: ExecutedToolCallBatch["fatal"];

  while (cursor < toolCalls.length) {
    if (sequential && batch.toolPlan.executionStarted && !batch.signal?.aborted) {
      const steering = getSteeringAtCheckpoint(batch.config);
      steeringMessages = Array.isArray(steering) ? steering : await steering;
    }
    if (steeringMessages.length > 0) {
      break;
    }

    const entries: FinalizedToolCallEntry[] = [];
    let started: StartedToolCall[] = [];
    let thrown: ExecutedToolCallBatch["fatal"];
    const ordered: Array<FinalizedToolCallOutcome | undefined> = [];
    const settle = async (
      index: number,
      entry: ReadyPreparedToolCall,
      outcome: ExecutedToolCallOutcome,
    ) => {
      const finalized = await completeStartedToolCall(batch, entry, outcome, sequential);
      ordered[index] = finalized;
      return finalized;
    };
    try {
      // Sequential groups commit before preparing the next call. Parallel groups
      // prepare together, then commit in source order after their started work settles.
      try {
        while (cursor < toolCalls.length) {
          const toolCall = toolCalls[cursor++];
          if (!toolCall) {
            continue;
          }
          const entry = await prepareToolCallEntry(batch, toolCall);
          entries.push(entry);
          if (!("kind" in entry)) {
            await emitToolExecutionEnd(entry, batch);
          }
          if (sequential || batch.signal?.aborted) {
            break;
          }
        }
      } catch (error) {
        fatal = mergeToolExecutionFailure(fatal, error);
        throw error;
      }

      const hasReady = entries.some((entry) => "kind" in entry);
      if (sequential && batch.toolPlan.executionStarted && hasReady && !batch.signal?.aborted) {
        const steering = getSteeringAtCheckpoint(batch.config);
        steeringMessages = Array.isArray(steering) ? steering : await steering;
      }
      for (const [index, entry] of entries.entries()) {
        ordered[index] = "kind" in entry ? undefined : entry;
      }

      const launched =
        steeringMessages.length > 0
          ? undefined
          : await launchParallelToolCalls(entries, batch.toolPlan);
      fatal = launched?.rejected ? { error: launched.rejected.error } : undefined;
      started = launched?.started ?? [];
      const startedIndices = new Set(started.map(({ index }) => index));
      // Streamed batches serialize admission until source execution begins.
      // Parallel bodies may overlap; exclusive tools retain the gate until finalization.
      if (!sequential && launched?.started.length && !launched.rejected) {
        batch.onParallelStarted?.();
      }
      for (const { index, entry, outcome } of launched?.completed ?? []) {
        await settle(index, entry, outcome);
      }
      const skippedIndex =
        steeringMessages.length > 0 ? 0 : (launched?.rejected?.index ?? entries.length);
      if (steeringMessages.length > 0) {
        for (const entry of entries) {
          if ("kind" in entry) {
            entry.execution.dispose();
          }
        }
      }
      for (let index = skippedIndex; index < entries.length; index++) {
        const entry = entries[index];
        if (!entry || !("kind" in entry) || startedIndices.has(index) || ordered[index]) {
          continue;
        }
        // A sequential admission failure retains preparation until its synthetic
        // transcript commits; parallel and steering skips release before outcome hooks.
        if (!sequential) {
          entry.execution.dispose();
        }
        ordered[index] = await completeUnstartedToolCall(batch, entry.toolCall, {
          reason: fatal ? "admission" : "steering",
          args: entry.execution.args,
          startEmitted: true,
          hideFromChannelProgress: hidesToolCallFromChannelProgress(batch, entry.toolCall),
        });
      }
      if (launched) {
        // A later admission rejection cannot settle the batch before its active prefix.
        const settled = await Promise.allSettled(
          started.map(async ({ index, entry, outcome }) => settle(index, entry, await outcome)),
        );
        started = [];
        fatal = mergeRejectedToolOutcomes(fatal, settled);
      }
      try {
        for (const finalized of ordered) {
          if (finalized) {
            messages.push(await emitToolResultMessage(finalized, batch.emit));
            finalizedCalls.push(finalized);
          }
        }
      } catch (error) {
        fatal = mergeToolExecutionFailure(fatal, error);
        throw error;
      }
    } catch (error) {
      thrown = mergeToolExecutionFailure(fatal, error);
    } finally {
      // A local persistence failure cannot release another accepted tool while it still runs.
      thrown =
        (await drainToolCallGroup(
          started,
          entries,
          thrown ?? fatal,
          async ({ index, entry }, outcome) => {
            const finalized = await settle(index, entry, outcome);
            messages.push(await emitToolResultMessage(finalized, batch.emit));
            finalizedCalls.push(finalized);
          },
        )) ?? thrown;
    }
    if (thrown) {
      throw thrown.error;
    }
    if (steeringMessages.length > 0 || fatal || batch.signal?.aborted) {
      break;
    }
  }

  // Steering accepted while tools ran must outrank the stop hook in either mode.
  if (!fatal && !batch.signal?.aborted && steeringMessages.length === 0) {
    const steering = getSteeringAtCheckpoint(batch.config);
    steeringMessages = Array.isArray(steering) ? steering : await steering;
  }
  const skippedReason = fatal ? "admission" : steeringMessages.length > 0 ? "steering" : undefined;
  try {
    for (; cursor < toolCalls.length; cursor++) {
      const toolCall = toolCalls[cursor];
      if (!toolCall) {
        continue;
      }
      const finalized = await completeUnstartedToolCall(batch, toolCall, {
        reason: skippedReason,
        hideFromChannelProgress: hidesToolCallFromChannelProgress(batch, toolCall),
      });
      messages.push(await emitToolResultMessage(finalized, batch.emit));
      finalizedCalls.push(finalized);
    }
  } catch (error) {
    throw mergeToolExecutionFailure(fatal, error).error;
  }

  return {
    messages,
    steeringMessages,
    ...resolveToolBatchTermination(finalizedCalls),
    ...(fatal ? { fatal } : {}),
  };
}

type ValidatedToolCallOutcome = PreparedToolCall | ImmediateToolCallOutcome;

async function prepareToolCallEntry(
  batch: ToolBatchContext,
  toolCall: AgentToolCall,
): Promise<FinalizedToolCallEntry> {
  const hideFromChannelProgress = hidesToolCallFromChannelProgress(batch, toolCall);
  await emitToolExecutionStart(batch, toolCall, hideFromChannelProgress);
  const preparation = await prepareToolCall(batch, toolCall);
  if (preparation.kind === "immediate") {
    return await finalizeToolCallOutcome(
      batch,
      {
        toolCall,
        result: preparation.result,
        isError: preparation.isError,
        executionStarted: false,
        ...(preparation.errorKind ? { errorKind: preparation.errorKind } : {}),
        ...(hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
      },
      toolCall.arguments,
    );
  }
  const inputQueue = getInternalSteeringQueueObserver(batch.config.getSteeringMessages);
  const subscribeInput = inputQueue?.subscribe;
  const execution = await prepareToolCallExecution(
    preparation,
    {
      assistantMessage: batch.assistantMessage,
      pendingInput:
        inputQueue && subscribeInput
          ? { hasPending: () => inputQueue.peek().length > 0, subscribe: subscribeInput }
          : undefined,
      toolCall: preparation.toolCall,
      loadTool: (tool) => runTools.load(batch.currentContext, tool),
      hasUnobservedAsyncToolResults:
        batch.hasUnobservedAsyncToolResults ||
        batch.assistantMessage.content
          .slice(0, batch.assistantMessage.content.indexOf(toolCall))
          .some((item) => item.type === "toolCall" && item.async === true),
    },
    batch.signal,
    batch.emit,
    batch.isLocalError,
    batch.config.toolInterruptions,
  );
  if (execution.kind === "ready" && batch.durability) {
    const durability = batch.durability;
    const execute = execution.execute;
    execution.execute = async (onStart) => {
      await durability.intent(batch.assistantMessage, toolCall.id);
      return execute(onStart);
    };
  }
  return execution.kind === "immediate"
    ? await finalizeExecutedToolCall(batch, preparation, execution.outcome, preparation.args)
    : { ...preparation, execution };
}

async function resolveToolCallTool(
  batch: ToolBatchContext,
  toolCall: AgentToolCall,
): Promise<ResolvedToolCallOutcome> {
  const cached = batch.resolved.get(toolCall);
  if (cached) {
    return cached;
  }
  let resolution: ResolvedToolCallOutcome;
  try {
    let tool = batch.currentContext.tools?.find((t) => t.name === toolCall.name);
    if (!tool) {
      const resolvedTool = await batch.config.resolveDeferredTool?.(
        {
          assistantMessage: batch.assistantMessage,
          toolCall,
          context: batch.currentContext,
        },
        batch.signal,
      );
      // Keep execution and lifecycle/audit identity aligned with the original model call.
      if (resolvedTool && resolvedTool.name !== toolCall.name) {
        throw new Error(
          `Deferred tool resolver returned "${resolvedTool.name}" for requested "${toolCall.name}"`,
        );
      }
      tool = runTools.append(batch.currentContext, resolvedTool);
    }
    resolution = { kind: "resolved", ...(tool ? { tool } : {}) };
  } catch (error) {
    if (batch.isLocalError?.(error)) {
      throw error;
    }
    resolution = { kind: "error", error };
  }
  batch.resolved.set(toolCall, resolution);
  return resolution;
}

async function prepareToolCall(
  batch: ToolBatchContext,
  toolCall: AgentToolCall,
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
  if (batch.signal?.aborted) {
    return immediateToolCallError("Operation aborted");
  }
  const repeat = batch.repeatBlocks?.get(toolCall);
  if (repeat) {
    return { kind: "immediate", isError: true, result: createToolRepeatStopResult(repeat) };
  }
  const validation = await validateToolCall(batch, toolCall);
  if (validation.kind === "immediate") {
    return validation;
  }
  const { args: validatedArgs } = validation;

  try {
    if (batch.config.beforeToolCall) {
      const beforeResult = await batch.config.beforeToolCall(
        {
          assistantMessage: batch.assistantMessage,
          toolCall,
          args: validatedArgs,
          context: batch.currentContext,
        },
        batch.signal,
      );
      if (batch.signal?.aborted) {
        return immediateToolCallError("Operation aborted");
      }
      if (beforeResult?.block) {
        return immediateToolCallError(beforeResult.reason || "Tool execution was blocked");
      }
    }
    if (batch.signal?.aborted) {
      return immediateToolCallError("Operation aborted");
    }
    return validation;
  } catch (error) {
    if (batch.isLocalError?.(error)) {
      throw error;
    }
    return immediateToolCallError(coerceErrorMessage(error));
  }
}

async function validateToolCall(
  batch: ToolBatchContext,
  toolCall: AgentToolCall,
): Promise<ValidatedToolCallOutcome> {
  const resolution = await resolveToolCallTool(batch, toolCall);
  if (resolution.kind === "error") {
    return immediateToolCallError(
      batch.signal?.aborted ? "Operation aborted" : coerceErrorMessage(resolution.error),
    );
  }
  const tool = resolution.tool;
  if (!tool) {
    return immediateToolCallError(`Tool ${toolCall.name} not found`, "unknown-tool");
  }

  return prepareResolvedToolCall(tool, toolCall);
}

/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */

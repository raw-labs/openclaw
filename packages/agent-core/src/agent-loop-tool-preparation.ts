import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import * as runTools from "./agent-loop-run-tools.js";
import {
  prepareToolCallExecution,
  prepareResolvedToolCall,
  type FinalizedToolCallEntry,
  type PreparedToolCall,
} from "./agent-loop-tool-execution.js";
import type { ToolBatchContext } from "./agent-loop.js";
import { emitToolExecutionStart } from "./agent-stream-response.js";
import { getInternalSteeringQueueObserver } from "./internal-hooks.js";
import {
  finalizeToolCallOutcome,
  finalizeExecutedToolCall,
  immediateToolCallError,
  hidesToolCallFromChannelProgress,
  type ResolvedToolCallOutcome,
  type ImmediateToolCallOutcome,
} from "./tool-call-outcome.js";
import { createToolRepeatStopResult } from "./tool-repeat-guard.js";
import type { AgentToolCall } from "./types.js";

type ValidatedToolCallOutcome = PreparedToolCall | ImmediateToolCallOutcome;

export async function prepareToolCallEntry(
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

export async function resolveToolCallTool(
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

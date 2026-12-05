import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  AgentDurabilityError,
  isAgentDurabilityFailure,
  parseInternalAgentTransition,
  applyInternalAgentTransition,
  type InternalAgentTransition,
  type InternalAgentCheckpoint,
  type InternalAgentDurability,
} from "./agent-durability.js";
import {
  captureAgent,
  createTurnSequenceStream,
  finishMessageStream,
  makeAssistantMessage,
  makeCall,
  makeTool,
  model,
  startToolCalls,
  user,
} from "./agent-loop.test-support.js";
import {
  isSyntheticMissingToolResult,
  makeMissingToolResult,
} from "./harness/session/tool-result-pairing.js";
import { setInternalAgentDurability } from "./internal-hooks.js";
import type { AgentMessage } from "./types.js";

function journal(initial?: InternalAgentCheckpoint) {
  let checkpoint = initial ? structuredClone(initial) : undefined;
  const writes: InternalAgentCheckpoint[] = [];
  return {
    writes,
    get checkpoint() {
      return checkpoint;
    },
    async load() {
      return checkpoint;
    },
    async commit(next: InternalAgentTransition) {
      checkpoint = applyInternalAgentTransition(checkpoint, structuredClone(next));
      writes.push(checkpoint);
    },
  } satisfies InternalAgentDurability & {
    writes: InternalAgentCheckpoint[];
    readonly checkpoint: InternalAgentCheckpoint | undefined;
  };
}

function result(callId: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName: callId,
    content: [{ type: "text", text: "saved receipt" }],
    isError: false,
    timestamp: 2,
  };
}

describe("native agent execution checkpoints", () => {
  it("classifies wrapped checkpoint failures without reading custom diagnostic iterators", () => {
    const failure = new AgentDurabilityError(new Error("commit rejected"));
    const aggregate = new AggregateError([failure], "cleanup failed");
    Object.defineProperty(aggregate.errors, Symbol.iterator, {
      get() {
        throw new Error("Unreadable diagnostics");
      },
    });
    expect(isAgentDurabilityFailure(aggregate)).toBe(true);
    expect(isAgentDurabilityFailure(new AggregateError([], "ordinary failure"))).toBe(false);
  });

  it("awaits durable intent before admitting a real tool and retains the terminal answer", async () => {
    const intent = createDeferred();
    const release = createDeferred();
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "effect" }],
      details: {},
    }));
    const { agent } = captureAgent([{ ...makeTool("effect"), execute }]);
    const state = journal();
    setInternalAgentDurability(agent, {
      load: () => state.load(),
      async commit(checkpoint) {
        if (checkpoint.kind === "start") {
          intent.resolve();
          await release.promise;
        }
        await state.commit(checkpoint);
      },
    });
    const running = agent.prompt("do it");
    await intent.promise;
    expect(execute).not.toHaveBeenCalled();
    release.resolve();
    await running;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(state.checkpoint).toMatchObject({
      phase: "complete",
      answer: { content: [{ text: "done" }] },
    });
  });

  it("recovers committed results, interrupts uncertain tools and executes only unstarted calls", async () => {
    const calls = [makeCall("done"), makeCall("uncertain"), makeCall("pending")];
    const assistant = { ...makeAssistantMessage(calls), turnId: "current-response" };
    const executed: string[] = [];
    const { agent, requests } = captureAgent(
      calls.map((call) => makeTool(call.name, executed)),
      {
        initialState: {
          messages: [
            user("old"),
            { ...makeAssistantMessage([makeCall("uncertain")]), turnId: "old-response" },
            result("uncertain"),
            user("new"),
            assistant,
            result("done"),
          ],
        },
        streamFn: createTurnSequenceStream([[{ type: "text", text: "recovered" }]]),
      },
    );
    setInternalAgentDurability(
      agent,
      journal({
        phase: "tools",
        batches: [{ assistant, started: ["done", "uncertain"], terminal: [] }],
      }),
    );
    await agent.resume();
    expect(executed).toEqual(["pending"]);
    const recovered = agent.state.messages.filter(
      (message) => message.role === "toolResult" && message.toolCallId === "uncertain",
    );
    expect(recovered).toHaveLength(2);
    expect(recovered.at(-1)).toMatchObject({ isError: true, details: { outcome: "unknown" } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolCallId: "pending" }),
    );
  });

  it("does not mistake active-round transcript repair or later reused IDs for effect receipts", async () => {
    const calls = [makeCall("done"), makeCall("uncertain"), makeCall("pending")];
    const assistant = { ...makeAssistantMessage(calls), turnId: "active-repaired-response" };
    const later = { ...makeAssistantMessage([makeCall("pending")]), turnId: "later-response" };
    const old = { ...makeAssistantMessage([makeCall("old-missing")]), turnId: "old-response" };
    const executed: string[] = [];
    const { agent, requests } = captureAgent(
      calls.map((call) => makeTool(call.name, executed)),
      {
        initialState: {
          messages: [
            user(),
            old,
            makeMissingToolResult({ toolCallId: "old-missing" }),
            assistant,
            result("done"),
            makeMissingToolResult({ toolCallId: "uncertain" }),
            makeMissingToolResult({ toolCallId: "pending" }),
            later,
            result("pending"),
          ],
        },
      },
      [[{ type: "text", text: "recovered real results" }]],
    );
    setInternalAgentDurability(
      agent,
      journal({
        phase: "tools",
        batches: [{ assistant, started: ["done", "uncertain"], terminal: [] }],
      }),
    );
    await agent.resume();
    expect(executed).toEqual(["pending"]);
    const recovered = requests[0] ?? [];
    expect(
      recovered.filter((item) => item.role === "toolResult" && isSyntheticMissingToolResult(item)),
    ).toEqual([expect.objectContaining({ toolCallId: "old-missing" })]);
    expect(recovered).toContainEqual(
      expect.objectContaining({
        role: "toolResult",
        toolCallId: "done",
        content: [{ type: "text", text: "saved receipt" }],
      }),
    );
    expect(recovered).toContainEqual(
      expect.objectContaining({
        role: "toolResult",
        toolCallId: "uncertain",
        details: { status: "interrupted", reason: "restart", outcome: "unknown" },
      }),
    );
    expect(
      recovered.filter((item) => item.role === "toolResult" && item.toolCallId === "pending"),
    ).toHaveLength(2);
    expect(recovered.at(-1)).toMatchObject({
      role: "toolResult",
      toolCallId: "pending",
      content: [{ type: "text", text: "pending result" }],
    });
  });

  it("does not repeat recovered effects when recovery itself stops at the next request", async () => {
    const assistant = { ...makeAssistantMessage([makeCall("pending")]), turnId: "first-crash" };
    const state = journal({
      phase: "tools",
      batches: [{ assistant, started: [], terminal: [] }],
    });
    const executed: string[] = [];
    const crash = new Error("request interrupted during recovery");
    const { agent: first } = captureAgent([makeTool("pending", executed)], {
      initialState: { messages: [user(), assistant] },
      streamFn: () => {
        throw crash;
      },
      runtime: {
        streamSimple: vi.fn(),
        isLocalError: (error) => error === crash,
      },
    });
    setInternalAgentDurability(first, state);
    await expect(first.resume()).rejects.toBe(crash);
    expect(state.checkpoint?.phase).toBe("request");
    const { agent: second, requests } = captureAgent(
      [makeTool("pending", executed)],
      { initialState: { messages: structuredClone(first.state.messages) } },
      [[{ type: "text", text: "finished after second recovery" }]],
    );
    setInternalAgentDurability(second, state);
    await second.resume();
    expect(executed).toEqual(["pending"]);
    expect(requests[0]).toContainEqual(
      expect.objectContaining({
        role: "toolResult",
        toolCallId: "pending",
        isError: false,
      }),
    );
    expect(state.checkpoint?.phase).toBe("complete");
  });

  it("reprojects a saved terminal response without asking the model again", async () => {
    const answer = {
      ...makeAssistantMessage([{ type: "text", text: "saved final" }]),
      turnId: "answer",
    };
    for (const [complete, persisted] of [
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ]) {
      const stream = vi.fn();
      const { agent, events } = captureAgent([], {
        initialState: { model, messages: persisted ? [user(), answer] : [user()] },
        streamFn: stream,
      });
      const state = journal(
        complete
          ? { phase: "complete", answer }
          : {
              phase: "tools",
              batches: [{ assistant: answer, started: [], terminal: [] }],
            },
      );
      setInternalAgentDurability(agent, state);
      await agent.resume();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "message_end",
          message: answer,
          ...(persisted ? { recovered: true } : {}),
        }),
      );
      expect(events).toContainEqual(expect.objectContaining({ type: "turn_end", message: answer }));
      expect(stream).not.toHaveBeenCalled();
      expect(agent.state.messages.filter((message) => message.role === "assistant")).toEqual([
        answer,
      ]);
      await agent.resume();
      expect(agent.state.messages.filter((message) => message.role === "assistant")).toEqual([
        answer,
      ]);
    }
  });

  it("retries interrupted inference from a request boundary", async () => {
    const { agent, requests } = captureAgent([], { initialState: { messages: [user()] } }, [
      [{ type: "text", text: "retried" }],
    ]);
    setInternalAgentDurability(agent, journal({ phase: "request", batches: [] }));
    await agent.resume();
    expect(requests).toHaveLength(1);
    expect(agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "retried" }] });
  });

  it("preserves every overlapping streamed fragment before its effect starts", async () => {
    const stream = createAssistantMessageEventStream();
    const both = createDeferred();
    const finish = createDeferred();
    let started = 0;
    const tools = ["first", "second"].map((name) =>
      Object.assign(makeTool(name), {
        execute: async () => {
          if (++started === 2) {
            both.resolve();
          }
          await finish.promise;
          return { content: [], details: {} };
        },
      }),
    );
    const { agent } = captureAgent(tools, { streamFn: () => stream });
    const state = journal();
    setInternalAgentDurability(agent, state);
    const running = agent.prompt("stream");
    const calls = tools.map(({ name }) => Object.assign(makeCall(name), { async: true }));
    startToolCalls(stream, calls);
    await both.promise;
    expect(state.checkpoint).toMatchObject({
      phase: "tools",
      batches: [{ started: ["first"] }, { started: ["second"] }],
    });
    finishMessageStream(stream, makeAssistantMessage(calls));
    finish.resolve();
    // Close the live test run after observing the overlapping durable intents.
    agent.abort();
    await running;
  });

  it("matches sanitized transcript fragments without relying on usage or thinking signatures", async () => {
    const saved = {
      ...makeAssistantMessage([
        { type: "thinking", thinking: "reason", thinkingSignature: "old-signature" },
        makeCall("done"),
      ]),
      turnId: "stable",
    };
    const restored = {
      ...saved,
      content: [makeCall("done")],
      usage: { ...saved.usage, input: 123 },
    };
    const execute = vi.fn();
    const { agent } = captureAgent(
      [{ ...makeTool("done"), execute }],
      {
        initialState: { messages: [user(), restored, result("done")] },
      },
      [[{ type: "text", text: "after saved tool" }]],
    );
    setInternalAgentDurability(
      agent,
      journal({
        phase: "tools",
        batches: [{ assistant: saved, started: ["done"], terminal: [] }],
      }),
    );
    await agent.resume();
    expect(execute).not.toHaveBeenCalled();
    expect(
      agent.state.messages.filter(
        (message) => message.role === "assistant" && message.turnId === "stable",
      ),
    ).toHaveLength(1);
  });

  it("retains terminal tool control across the result/checkpoint gap", async () => {
    const assistant = { ...makeAssistantMessage([makeCall("yield")]), turnId: "yield-response" };
    const streamFn = vi.fn();
    const { agent } = captureAgent([makeTool("yield")], {
      initialState: { messages: [user(), assistant, result("yield")] },
      streamFn,
    });
    setInternalAgentDurability(
      agent,
      journal({
        phase: "tools",
        batches: [{ assistant, started: ["yield"], terminal: ["yield"] }],
      }),
    );
    await agent.resume();
    expect(streamFn).not.toHaveBeenCalled();
  });

  it("preserves executable state for restart aborts but closes ordinary user Stop", async () => {
    for (const restart of [true, false]) {
      const started = createDeferred();
      const tool = {
        ...makeTool("wait"),
        execute: async (_id: string, _args: unknown, signal?: AbortSignal) => {
          started.resolve();
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { content: [], details: {} };
        },
      };
      const { agent } = captureAgent([tool]);
      const state = journal();
      setInternalAgentDurability(agent, {
        ...state,
        preserveOnAbort: (reason) => reason === "restart",
      });
      const running = agent.prompt("wait");
      await started.promise;
      agent.abort(restart ? "restart" : "user-stop");
      await running;
      expect(state.checkpoint?.phase).toBe(restart ? "tools" : "complete");
    }
  });

  it("does not run effects when checkpoint persistence fails", async () => {
    const executed: string[] = [];
    const { agent } = captureAgent([makeTool("effect", executed)]);
    setInternalAgentDurability(agent, {
      load: async () => undefined,
      commit: async () => {
        throw new Error("disk full");
      },
    });
    await expect(agent.prompt("run")).rejects.toBeInstanceOf(AgentDurabilityError);
    expect(executed).toEqual([]);
  });

  it("keeps rejected durable intents pending instead of recording admission receipts", async () => {
    const executed: string[] = [];
    const tools = ["effect", "tail"].map((name) =>
      Object.assign(makeTool(name, executed), {
        executionMode: "sequential" as const,
      }),
    );
    const { agent } = captureAgent(tools);
    const state = journal();
    let failed = false;
    setInternalAgentDurability(agent, {
      load: () => state.load(),
      async commit(event) {
        if (event.kind === "start" && !failed) {
          failed = true;
          throw new Error("intent write rejected");
        }
        await state.commit(event);
      },
    });
    await expect(agent.prompt("run")).rejects.toBeInstanceOf(AgentDurabilityError);
    expect(executed).toEqual([]);
    expect(agent.state.messages.filter((message) => message.role === "toolResult")).toEqual([]);
    await agent.resume();
    expect(executed).toEqual(["effect", "tail"]);
    expect(state.checkpoint?.phase).toBe("complete");
  });

  it("admits a response larger than the former aggregate checkpoint cap", async () => {
    const executed: string[] = [];
    const call = { ...makeCall("effect"), arguments: { payload: "x".repeat(9 * 1024 * 1024) } };
    const { agent } = captureAgent(
      [{ ...makeTool("effect", executed), parameters: Type.Object({ payload: Type.String() }) }],
      {},
      [[call], [{ type: "text", text: "done" }]],
    );
    const state = journal();
    setInternalAgentDurability(agent, state);
    await agent.prompt("run");
    expect(executed).toEqual(["effect"]);
    expect(state.checkpoint?.phase).toBe("complete");
  });

  it("owns mutable recovery state when the journal returns frozen transcript entries", async () => {
    const assistant = { ...makeAssistantMessage([makeCall("pending")]), turnId: "frozen-response" };
    const saved: InternalAgentCheckpoint = {
      phase: "tools",
      batches: [{ assistant, started: [], terminal: [] }],
    };
    Object.freeze(saved.batches[0]?.started);
    Object.freeze(saved.batches[0]?.terminal);
    Object.freeze(saved.batches[0]);
    Object.freeze(saved.batches);
    Object.freeze(saved);
    const executed: string[] = [];
    const { agent } = captureAgent(
      [makeTool("pending", executed)],
      { initialState: { messages: [user(), assistant] } },
      [[{ type: "text", text: "recovered frozen checkpoint" }]],
    );
    const state = journal(saved);
    setInternalAgentDurability(agent, state);
    await agent.resume();
    expect(executed).toEqual(["pending"]);
    expect(saved.batches[0]?.started).toEqual([]);
    expect(state.checkpoint?.phase).toBe("complete");
  });

  it("rejects malformed transitions and obsolete draft snapshots", () => {
    expect(() =>
      parseInternalAgentTransition({ version: 1, phase: "request", batches: [] }),
    ).toThrow("malformed");
    expect(() =>
      parseInternalAgentTransition({ kind: "response", assistant: { role: "assistant" } }),
    ).toThrow("malformed");
    expect(parseInternalAgentTransition({ kind: "request" })).toEqual({ kind: "request" });
  });
});

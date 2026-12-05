import { stat } from "node:fs/promises";
import { Type } from "typebox";
import { assert, expect, it, vi } from "vitest";
import { AgentDurableCursor } from "../../../packages/agent-core/src/agent-durability.js";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { createNativeDurabilityJournal } from "../../config/sessions/native-execution-checkpoint.js";
import { resolveSessionTranscriptDatabasePath } from "../../config/sessions/session-accessor.transcript-target.js";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { agentSessionResumeDurable } from "./agent-session-prompting.js";
import { withSessionState } from "./session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import { SessionManager } from "./session-manager.js";

const NATIVE_DURABILITY_CUSTOM_TYPE = "openclaw.native-harness-checkpoint";

registerAgentSessionLoopTestLifecycle();

it("reopens SQLite checkpoints and resumes only unstarted effects through the native session", async () => {
  await withSessionState("native-durable-resume", async ({ state, scope }) => {
    await withSelectedTranscriptReader(scope, async () => {
      const manager = await SessionManager.openAsync(scope, state.workspaceDir);
      await manager.appendMessageAsync({ role: "user", content: "Finish the batch", timestamp: 1 });
      const assistant = createAssistant(
        testModel,
        ["saved", "uncertain", "unstarted"].map((id) => ({
          type: "toolCall",
          id,
          name: "effect",
          arguments: {},
        })),
        "toolUse",
      );
      assistant.turnId = "durable-batch";
      await manager.appendMessageAsync(assistant);
      await manager.appendMessageAsync(
        makeTextToolResult("saved", "effect", "committed", false, 2),
      );
      const cursor = new AgentDurableCursor(
        createNativeDurabilityJournal(manager, { runId: "interrupted" }),
      );
      await cursor.request();
      await cursor.response(assistant);
      await cursor.intent(assistant, "saved");
      await cursor.intent(assistant, "uncertain");

      const reopened = await SessionManager.openAsync(scope, state.workspaceDir);
      const execute = vi.fn(async (_id: string) => ({
        content: [{ type: "text" as const, text: "new effect" }],
        details: {},
      }));
      streamMocks.streamSimple.mockImplementation((model, context) => {
        const results = context.messages.filter((message) => message.role === "toolResult");
        expect(results).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ toolCallId: "saved", isError: false }),
            expect.objectContaining({ toolCallId: "uncertain", isError: true }),
            expect.objectContaining({ toolCallId: "unstarted", isError: false }),
          ]),
        );
        return createAssistantResultStream(createAssistant(model, "Recovered answer"));
      });
      const { session } = await createTestSession({
        sessionManager: reopened,
        nativeDurability: { runId: "recovery", recoverRunId: "interrupted" },
        customTools: [{ ...createStubTool("effect"), execute }],
      });
      expect(await session[agentSessionResumeDurable]()).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]?.[0]).toBe("unstarted");
      expect(
        await createNativeDurabilityJournal(reopened, { runId: "recovery" }).load(),
      ).toMatchObject({
        phase: "complete",
        answer: { content: [{ text: "Recovered answer" }] },
      });
    });
  });
});

it("establishes replacement custody before extension preparation and restores its prompt override", async () => {
  await withSessionState("native-adopt-before-preparation", async ({ state, scope }) => {
    await withSelectedTranscriptReader(scope, async () => {
      const manager = await SessionManager.openAsync(scope, state.workspaceDir);
      const cursor = new AgentDurableCursor(
        createNativeDurabilityJournal(manager, { runId: "original" }),
      );
      await manager.appendMessageAsync({ role: "user", content: "Original task", timestamp: 1 });
      await cursor.request();
      const assistant = createAssistant(
        testModel,
        [{ type: "toolCall", id: "pending", name: "effect", arguments: {} }],
        "toolUse",
      );
      await cursor.response(assistant);
      await manager.appendMessageAsync(assistant);
      const execute = vi.fn(async () => ({ content: [], details: {} }));
      const tools = [{ ...createStubTool("effect"), execute }];
      const observed = vi.fn();
      const recovering = await createTestSession({
        sessionManager: await SessionManager.openAsync(scope, state.workspaceDir),
        nativeDurability: { runId: "first-recovery", recoverRunId: "original" },
        customTools: tools,
        extension: (api) => {
          api.on("before_agent_start", async (event) => {
            const reopened = await SessionManager.openAsync(scope, state.workspaceDir);
            observed(
              await createNativeDurabilityJournal(reopened, {
                runId: "next",
                recoverRunId: "first-recovery",
              }).load(),
            );
            expect(event.prompt).toBe("Original task");
            return { systemPrompt: "Recovered extension override" };
          });
        },
      });
      streamMocks.streamSimple.mockImplementation((model, context) => {
        expect(context.systemPrompt).toBe("Recovered extension override");
        return createAssistantResultStream(createAssistant(model, "Recovered"));
      });
      expect(await recovering.session[agentSessionResumeDurable]()).toBe(true);
      expect(observed).toHaveBeenCalledWith(expect.objectContaining({ phase: "tools" }));
      expect(execute).toHaveBeenCalledTimes(1);
      expect(streamMocks.streamSimple).toHaveBeenCalledTimes(1);
    });
  });
});

it("does not adopt another run's cursor or a fork's copied live computation", async () => {
  await withSessionState("native-durable-identity", async ({ state, scope }) => {
    await withSelectedTranscriptReader(scope, async () => {
      const manager = await SessionManager.openAsync(scope, state.workspaceDir);
      const journal = createNativeDurabilityJournal(manager, { runId: "original" });
      await journal.commit({ kind: "request" });
      expect(
        await createNativeDurabilityJournal(manager, { runId: "other" }).load(),
      ).toBeUndefined();
      await manager.appendResetBoundaryAsync("reset");
      expect(await journal.load()).toBeUndefined();
      await journal.commit({ kind: "request" });
      await manager.appendCustomEntryAsync(NATIVE_DURABILITY_CUSTOM_TYPE, {
        sessionId: "another-session",
        runId: "original",
        checkpoint: { version: 1, phase: "request", batches: [] },
      });
      expect(await journal.load()).toBeUndefined();
    });
  });
});

it("fails closed on an unsupported stored checkpoint instead of starting inference", async () => {
  await withSessionState("native-durable-version", async ({ state, scope }) => {
    await withSelectedTranscriptReader(scope, async () => {
      const manager = await SessionManager.openAsync(scope, state.workspaceDir);
      await manager.appendCustomEntryAsync(NATIVE_DURABILITY_CUSTOM_TYPE, {
        sessionId: manager.getSessionId(),
        runId: "original",
        checkpoint: { version: 999 },
      });
      await expect(
        createNativeDurabilityJournal(manager, { runId: "original" }).load(),
      ).rejects.toThrow();
      expect(streamMocks.streamSimple).not.toHaveBeenCalled();
    });
  });
});

it.each(["reset", "compaction"] as const)(
  "does not resume a pre-%s tool batch after reopening SQLite",
  async (boundary) => {
    await withSessionState(`native-durable-${boundary}`, async ({ state, scope }) => {
      await withSelectedTranscriptReader(scope, async () => {
        const manager = await SessionManager.openAsync(scope, state.workspaceDir);
        const first = await manager.appendMessageAsync({
          role: "user",
          content: "Old task",
          timestamp: 1,
        });
        const assistant = createAssistant(
          testModel,
          [
            {
              type: "toolCall",
              id: "obsolete",
              name: "effect",
              arguments: {},
            },
          ],
          "toolUse",
        );
        await manager.appendMessageAsync(assistant);
        const old = new AgentDurableCursor(
          createNativeDurabilityJournal(manager, { runId: "old" }),
        );
        await old.request();
        await old.response(assistant);
        assert(first, "Seed user entry must be committed");
        if (boundary === "reset") {
          await manager.appendResetBoundaryAsync("reset");
        } else {
          await manager.appendCompactionAsync("Old task summarized", first, 20);
        }
        const execute = vi.fn();
        const { session } = await createTestSession({
          sessionManager: await SessionManager.openAsync(scope, state.workspaceDir),
          nativeDurability: { runId: "recovery", recoverRunId: "old" },
          customTools: [{ ...createStubTool("effect"), execute }],
        });
        expect(await session[agentSessionResumeDurable]()).toBe(false);
        expect(execute).not.toHaveBeenCalled();
        expect(streamMocks.streamSimple).not.toHaveBeenCalled();
      });
    });
  },
);

it.each(["old transcript", "disabled", "enabled"] as const)(
  "keeps an older tool batch inert on an ordinary prompt (%s)",
  async (mode) => {
    await withSessionState("native-durable-compatibility", async ({ state, scope }) => {
      await withSelectedTranscriptReader(scope, async () => {
        const manager = await SessionManager.openAsync(scope, state.workspaceDir);
        await manager.appendMessageAsync({ role: "user", content: "Old task", timestamp: 1 });
        const assistant = createAssistant(
          testModel,
          [
            {
              type: "toolCall",
              id: "old-pending",
              name: "effect",
              arguments: {},
            },
          ],
          "toolUse",
        );
        await manager.appendMessageAsync(assistant);
        if (mode !== "old transcript") {
          const old = new AgentDurableCursor(
            createNativeDurabilityJournal(manager, { runId: "old" }),
          );
          await old.request();
          await old.response(assistant);
        }
        const execute = vi.fn();
        streamMocks.streamSimple.mockImplementation((model, context) => {
          expect(context.messages).not.toContainEqual(expect.objectContaining({ role: "custom" }));
          return createAssistantResultStream(createAssistant(model, "New task completed"));
        });
        const enabled = mode !== "disabled";
        const { session } = await createTestSession({
          sessionManager: manager,
          nativeDurability: enabled ? { runId: "new" } : undefined,
          customTools: [{ ...createStubTool("effect"), execute }],
        });
        await session.prompt("New foreground task");
        const { session: reopened } = await createTestSession({
          sessionManager: await SessionManager.openAsync(scope, state.workspaceDir),
          nativeDurability: { runId: "recovery", recoverRunId: "new" },
          customTools: [{ ...createStubTool("effect"), execute }],
        });
        expect(await reopened[agentSessionResumeDurable]()).toBe(enabled);
        expect(execute).not.toHaveBeenCalled();
        expect(streamMocks.streamSimple).toHaveBeenCalledTimes(1);
      });
    });
  },
);

it("measures checkpoint writes for a real SQLite-backed 100-call batch without changing effects", async () => {
  const measurements: Array<{
    enabled: boolean;
    milliseconds: number;
    checkpointRecords: number;
    checkpointJsonBytes: number;
    databaseAndWalGrowthBytes: number;
  }> = [];
  for (const enabled of [false, true]) {
    streamMocks.streamSimple.mockReset();
    await withSessionState("native-durable-cost", async ({ state, scope }) => {
      await withSelectedTranscriptReader(scope, async () => {
        const manager = await SessionManager.openAsync(scope, state.workspaceDir);
        const calls = Array.from({ length: 100 }, (_, index) => ({
          type: "toolCall" as const,
          id: `effect-${index}`,
          name: "effect",
          arguments: { index, payload: "x".repeat(1024) },
        }));
        const executed: string[] = [];
        streamMocks.streamSimple
          .mockImplementationOnce((model) =>
            createAssistantResultStream(createAssistant(model, calls, "toolUse")),
          )
          .mockImplementation((model) =>
            createAssistantResultStream(createAssistant(model, "Done")),
          );
        const { session } = await createTestSession({
          sessionManager: manager,
          nativeDurability: enabled ? { runId: "measured" } : undefined,
          customTools: [
            {
              ...createStubTool("effect"),
              parameters: Type.Object({ index: Type.Number(), payload: Type.String() }),
              executionMode: "sequential",
              execute: async (id) => {
                executed.push(id);
                return { content: [], details: {} };
              },
            },
          ],
        });
        const database = resolveSessionTranscriptDatabasePath(scope);
        const size = async () =>
          (
            await Promise.all(
              ["", "-wal", "-shm"].map((suffix) =>
                stat(database + suffix).then(
                  (value) => value.size,
                  () => 0,
                ),
              ),
            )
          ).reduce((sum, value) => sum + value, 0);
        const before = await size();
        const started = performance.now();
        await session.prompt("Run the ordered batch");
        const milliseconds = performance.now() - started;
        expect(executed).toEqual(calls.map((call) => call.id));
        const entries = manager
          .getEntries()
          .filter(
            (entry) =>
              entry.type === "custom" && entry.customType === NATIVE_DURABILITY_CUSTOM_TYPE,
          );
        expect(entries.length > 0).toBe(enabled);
        measurements.push({
          enabled,
          milliseconds: Math.round(milliseconds),
          checkpointRecords: entries.length,
          checkpointJsonBytes: entries.reduce(
            (sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)),
            0,
          ),
          databaseAndWalGrowthBytes: (await size()) - before,
        });
      });
    });
  }
  console.info(
    "native checkpoint cost (100 calls, 1 KiB arguments):",
    JSON.stringify(measurements),
  );
  // Arguments must not be copied on each start intent; timing is not a CI gate.
  expect(measurements.find((entry) => entry.enabled)?.checkpointJsonBytes).toBeLessThan(300_000);
});

it("reopens interleaved fragment transitions and fails closed on a missing link", async () => {
  await withSessionState("native-durable-deltas", async ({ state, scope }) => {
    await withSelectedTranscriptReader(scope, async () => {
      const manager = await SessionManager.openAsync(scope, state.workspaceDir);
      const cursor = new AgentDurableCursor(
        createNativeDurabilityJournal(manager, { runId: "original" }),
      );
      const fragment = (id: string) =>
        createAssistant(
          testModel,
          [
            {
              type: "toolCall",
              id,
              name: "effect",
              arguments: { id },
            },
          ],
          "toolUse",
        );
      const first = fragment("first");
      const second = fragment("second");
      await cursor.request();
      await cursor.response(first);
      await cursor.intent(first, "first");
      await cursor.response(second);
      await cursor.intent(second, "second");
      await cursor.terminal(first, "first");
      const reopened = await SessionManager.openAsync(scope, state.workspaceDir);
      const recovered = createNativeDurabilityJournal(reopened, {
        runId: "recovery",
        recoverRunId: "original",
      });
      expect(await recovered.load()).toMatchObject({
        phase: "tools",
        batches: [
          { assistant: first, started: ["first"], terminal: ["first"] },
          { assistant: second, started: ["second"], terminal: [] },
        ],
      });
      await reopened.appendCustomEntryAsync(NATIVE_DURABILITY_CUSTOM_TYPE, {
        sessionId: reopened.getSessionId(),
        runId: "original",
        format: 1,
        kind: "start",
        batch: 0,
        callId: "second",
        previous: { id: "missing-record", runId: "original" },
      });
      await expect(recovered.load()).rejects.toThrow("Incomplete native execution journal chain");
    });
  });
});

// Fixed seeds make every monkey schedule reproducible; expected decisions are
// derived from the generated ledger, not the checkpoint decoder under test.
it.each([1, 7, 42, 97, 255, 1024, 65537, 0xdeadbeef])(
  "survives seeded mixed-receipt SQLite recovery (seed=%s)",
  async (seed) => {
    let random = seed;
    const next = () => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      return random;
    };
    await withSessionState(`native-monkey-${seed}`, async ({ state, scope }) => {
      await withSelectedTranscriptReader(scope, async () => {
        const manager = await SessionManager.openAsync(scope, state.workspaceDir);
        await manager.appendMessageAsync({
          role: "user",
          content: "Finish monkey batch",
          timestamp: 1,
        });
        const ledger = Array.from({ length: 24 }, (_, i) => ({
          id: `seed-${seed}-call-${i}`,
          state: next() % 3, // 0: never started; 1: uncertain; 2: committed receipt
          payload: "λ🙂".repeat(next() % 128),
        }));
        const assistant = createAssistant(
          testModel,
          ledger.map(({ id, payload }) => ({
            type: "toolCall" as const,
            id,
            name: "effect",
            arguments: { payload },
          })),
          "toolUse",
        );
        assistant.turnId = `monkey-${seed}`;
        await manager.appendMessageAsync(assistant);
        const cursor = new AgentDurableCursor(
          createNativeDurabilityJournal(manager, { runId: "crashed" }),
        );
        await cursor.request();
        await cursor.response(assistant);
        // Scramble completion order independently from the assistant's call order.
        for (const call of ledger.toSorted((a, b) => a.payload.length - b.payload.length)) {
          if (call.state === 0) {
            continue;
          }
          await cursor.intent(assistant, call.id);
          if (call.state === 2) {
            await manager.appendMessageAsync(
              makeTextToolResult(call.id, "effect", `receipt:${call.id}`, false, 2),
            );
            // Some crashes occur after receipt persistence but before terminal checkpoint.
            if (next() % 2) {
              await cursor.terminal(assistant, call.id);
            }
          }
        }
        const executed: string[] = [];
        streamMocks.streamSimple.mockImplementation((model, context) => {
          const results = context.messages.filter((m) => m.role === "toolResult");
          for (const call of ledger) {
            const matches = results.filter((m) => m.toolCallId === call.id);
            expect(matches, call.id).toHaveLength(1);
            expect(matches[0]?.isError, call.id).toBe(call.state === 1);
          }
          return createAssistantResultStream(createAssistant(model, `finished:${seed}`));
        });
        const tools = [
          {
            ...createStubTool("effect"),
            parameters: Type.Object({ payload: Type.String() }),
            executionMode: "sequential" as const,
            execute: async (id: string) => {
              executed.push(id);
              return { content: [{ type: "text" as const, text: "new effect" }], details: {} };
            },
          },
        ];
        const { session } = await createTestSession({
          sessionManager: await SessionManager.openAsync(scope, state.workspaceDir),
          nativeDurability: { runId: "resumed", recoverRunId: "crashed" },
          customTools: tools,
        });
        expect(await session[agentSessionResumeDurable]()).toBe(true);
        expect(executed).toEqual(ledger.filter((call) => call.state === 0).map((call) => call.id));
        const { session: again } = await createTestSession({
          sessionManager: await SessionManager.openAsync(scope, state.workspaceDir),
          nativeDurability: { runId: "again", recoverRunId: "resumed" },
          customTools: tools,
        });
        expect(await again[agentSessionResumeDurable]()).toBe(true);
        expect(streamMocks.streamSimple).toHaveBeenCalledTimes(1);
        expect(executed).toHaveLength(ledger.filter((call) => call.state === 0).length);
      });
    });
  },
);

it("reopens chunked individual and aggregate payloads above the former 8 MiB cap", async () => {
  await withSessionState("native-large-payload", async ({ state, scope }) => {
    await withSelectedTranscriptReader(scope, async () => {
      const manager = await SessionManager.openAsync(scope, state.workspaceDir);
      const cursor = new AgentDurableCursor(
        createNativeDurabilityJournal(manager, { runId: "large" }),
      );
      await cursor.request();
      const responses = [9, 1].map((mib, index) =>
        createAssistant(
          testModel,
          [
            {
              type: "toolCall",
              id: `large-${index}`,
              name: "effect",
              arguments: { payload: "λ🙂".repeat(Math.ceil((mib * 1024 * 1024) / 6)) },
            },
          ],
          "toolUse",
        ),
      );
      for (const response of responses) {
        await cursor.response(response);
        await cursor.intent(
          response,
          response.content[0]!.type === "toolCall" ? response.content[0]!.id : "",
        );
      }
      const reopened = await SessionManager.openAsync(scope, state.workspaceDir);
      // Recovery must not request a whole-branch array, even with large old history.
      const branch = vi.spyOn(reopened, "getBranch").mockImplementation(() => {
        throw new Error("whole branch read");
      });
      const journal = createNativeDurabilityJournal(reopened, {
        runId: "resumed",
        recoverRunId: "large",
      });
      const saved = await journal.load();
      expect(saved).toMatchObject({
        phase: "tools",
        batches: responses.map((assistant, i) => ({
          assistant,
          started: [`large-${i}`],
          terminal: [],
        })),
      });
      branch.mockRestore();
      const records = manager
        .getEntries()
        .filter((e) => e.type === "custom" && e.customType === NATIVE_DURABILITY_CUSTOM_TYPE);
      for (const record of records) {
        expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThan(300_000);
      }
      const resumed = new AgentDurableCursor(journal);
      await resumed.load();
      await resumed.terminal(responses[0]!, "large-0");
      await resumed.complete();
      expect(
        await createNativeDurabilityJournal(
          await SessionManager.openAsync(scope, state.workspaceDir),
          {
            runId: "again",
            recoverRunId: "resumed",
          },
        ).load(),
      ).toMatchObject({ phase: "complete", answer: responses[1] });
    });
  });
});

it("ignores uncommitted response chunks after a write failure and refuses missing committed payloads", async () => {
  await withSessionState("native-payload-crash", async ({ state, scope }) => {
    await withSelectedTranscriptReader(scope, async () => {
      const manager = await SessionManager.openAsync(scope, state.workspaceDir);
      const cursor = new AgentDurableCursor(
        createNativeDurabilityJournal(manager, { runId: "crashed" }),
      );
      await cursor.request();
      const assistant = createAssistant(
        testModel,
        [
          {
            type: "toolCall",
            id: "pending",
            name: "effect",
            arguments: { text: "x".repeat(200_000) },
          },
        ],
        "toolUse",
      );
      const append = manager.appendCustomEntryAsync.bind(manager);
      let writes = 0;
      const failure = vi
        .spyOn(manager, "appendCustomEntryAsync")
        .mockImplementation(async (...args) => {
          if (++writes === 2) {
            throw new Error("injected chunk write failure");
          }
          return append(...args);
        });
      await expect(cursor.response(assistant)).rejects.toThrow("Could not commit");
      failure.mockRestore();
      const reopened = await SessionManager.openAsync(scope, state.workspaceDir);
      expect(await createNativeDurabilityJournal(reopened, { runId: "crashed" }).load()).toEqual({
        phase: "request",
        batches: [],
      });
      const request = reopened
        .getEntries()
        .findLast(
          (e) =>
            e.type === "custom" &&
            e.customType === NATIVE_DURABILITY_CUSTOM_TYPE &&
            (e.data as { kind?: string }).kind === "request",
        );
      assert(request);
      await reopened.appendCustomEntryAsync(NATIVE_DURABILITY_CUSTOM_TYPE, {
        format: 1,
        sessionId: reopened.getSessionId(),
        runId: "crashed",
        kind: "response",
        previous: { id: request.id, runId: "crashed" },
        payload: ["missing-chunk"],
      });
      await expect(
        createNativeDurabilityJournal(reopened, { runId: "crashed" }).load(),
      ).rejects.toThrow("incomplete");
    });
  });
});

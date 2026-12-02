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

it("does not adopt another run's cursor or a fork's copied live computation", async () => {
  await withSessionState("native-durable-identity", async ({ state, scope }) => {
    await withSelectedTranscriptReader(scope, async () => {
      const manager = await SessionManager.openAsync(scope, state.workspaceDir);
      const journal = createNativeDurabilityJournal(manager, { runId: "original" });
      await journal.commit({ version: 1, phase: "request", batches: [] });
      expect(
        await createNativeDurabilityJournal(manager, { runId: "other" }).load(),
      ).toBeUndefined();
      await manager.appendResetBoundaryAsync("reset");
      expect(await journal.load()).toBeUndefined();
      await journal.commit({ version: 1, phase: "request", batches: [] });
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
        await createNativeDurabilityJournal(manager, { runId: "old" }).commit({
          version: 1,
          phase: "tools",
          batches: [{ assistant, started: [], terminal: [] }],
        });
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
          await createNativeDurabilityJournal(manager, { runId: "old" }).commit({
            version: 1,
            phase: "tools",
            batches: [{ assistant, started: [], terminal: [] }],
          });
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

it("reopens interleaved fragment deltas and fails closed on a missing link", async () => {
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
        checkpoint: { version: 2, previous: "missing-record", batches: [] },
      });
      await expect(recovered.load()).rejects.toThrow("Incomplete native harness checkpoint chain");
    });
  });
});

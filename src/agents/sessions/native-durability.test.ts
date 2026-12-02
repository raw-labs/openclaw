import { expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import {
  createNativeDurabilityJournal,
  NATIVE_DURABILITY_CUSTOM_TYPE,
} from "../../config/sessions/native-execution-checkpoint.js";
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
      await createNativeDurabilityJournal(manager, { runId: "interrupted" }).commit({
        version: 1,
        phase: "tools",
        batches: [{ assistant, started: ["saved", "uncertain"], terminal: [] }],
      });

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

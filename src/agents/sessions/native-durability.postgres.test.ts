import { beforeAll, describe, expect, it, vi } from "vitest";
import { AgentDurableCursor } from "../../../packages/agent-core/src/agent-durability.js";
import { createNativeDurabilityJournal } from "../../config/sessions/native-execution-checkpoint.js";
import { resolveSessionTranscriptDatabasePath } from "../../config/sessions/session-accessor.transcript-target.js";
import { installDatabaseProcessRole } from "../../infra/database-engine/admission-scope.js";
import { installDatabaseEngineSelection } from "../../infra/database-engine/context.js";
import { resetDatabaseEngineSelectionForTest } from "../../infra/database-engine/context.test-support.js";
import { getPostgresPhysicalFactsForPath } from "../../infra/database-engine/physical-facts.js";
import { resolveDatabaseFamilyEngines } from "../../infra/database-engine/registry.js";
import { usePostgresTestHarness } from "../../infra/postgres-sync/postgres.test-support.js";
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

const harness = usePostgresTestHarness("nativefault");
registerAgentSessionLoopTestLifecycle();

describe.skipIf(!harness.connection)("native recovery through PostgreSQL commit failures", () => {
  beforeAll(() => {
    installDatabaseProcessRole("cli-oneshot");
    installDatabaseEngineSelection({
      effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
      postgres: { connection: harness.connection!, schemaPrefix: harness.prefix },
    });
    harness.onReset(resetDatabaseEngineSelectionForTest);
  });

  it.each(["server rejection", "lost acknowledgement"] as const)(
    "does not execute after %s; reopen uses the committed boundary",
    async (failure) => {
      await withSessionState("native-pg-failure", async ({ state, scope }) => {
        await withSelectedTranscriptReader(scope, async () => {
          const manager = await SessionManager.openAsync(scope, state.workspaceDir);
          const schema = getPostgresPhysicalFactsForPath(
            resolveSessionTranscriptDatabasePath(scope),
          )?.namespace;
          expect(schema).toBeTruthy();
          // Reject the real server write, not a mocked storage result. No tool may run.
          if (failure === "server rejection") {
            await harness.client.query(`
              CREATE FUNCTION "${schema}".reject_native_start() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN
                IF NEW.event_json::jsonb->'data'->>'kind' = 'start' THEN
                  RAISE EXCEPTION 'injected native intent rejection';
                END IF;
                RETURN NEW;
              END $$;
              CREATE TRIGGER reject_native_start BEFORE INSERT ON "${schema}".transcript_events
              FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_native_start();
            `);
          } else {
            // Actual PG commit, then simulate losing its receipt before the loop sees it.
            // This models acknowledgement loss, not a real TCP fault injection.
            const append = manager.appendCustomEntryAsync.bind(manager);
            vi.spyOn(manager, "appendCustomEntryAsync").mockImplementation(async (type, data) => {
              const id = await append(type, data);
              if ((data as { kind?: string })?.kind === "start") {
                throw new Error("injected lost commit acknowledgement");
              }
              return id;
            });
          }
          streamMocks.streamSimple
            .mockImplementationOnce((model) =>
              createAssistantResultStream(
                createAssistant(
                  model,
                  [{ type: "toolCall", id: "effect", name: "effect", arguments: {} }],
                  "toolUse",
                ),
              ),
            )
            .mockImplementation((model) =>
              createAssistantResultStream(createAssistant(model, "Recovered")),
            );
          const execute = vi.fn(async () => ({
            content: [{ type: "text" as const, text: "effect completed" }],
            details: {},
          }));
          const tools = [{ ...createStubTool("effect"), execute }];
          const { session } = await createTestSession({
            sessionManager: manager,
            nativeDurability: { runId: "failed" },
            customTools: tools,
          });
          await expect(session.prompt("Perform one effect")).rejects.toThrow("Could not commit");
          expect(execute).not.toHaveBeenCalled();
          expect(streamMocks.streamSimple).toHaveBeenCalledTimes(1);
          vi.restoreAllMocks();
          if (failure === "server rejection") {
            await harness.client.query(
              `DROP TRIGGER reject_native_start ON "${schema}".transcript_events`,
            );
          }
          const starts = await harness.client.query<{ count: string }>(`
            SELECT count(*) FROM "${schema}".transcript_events
            WHERE event_json::jsonb->'data'->>'kind' = 'start'
          `);
          expect(Number(starts.rows[0]!.count)).toBe(failure === "server rejection" ? 0 : 1);
          const reopened = await SessionManager.openAsync(scope, state.workspaceDir);
          const { session: recovery } = await createTestSession({
            sessionManager: reopened,
            nativeDurability: { runId: "recovery", recoverRunId: "failed" },
            customTools: tools,
          });
          expect(await recovery[agentSessionResumeDurable]()).toBe(true);
          // Rejected intent is unstarted; committed intent without a result is uncertain.
          expect(execute).toHaveBeenCalledTimes(failure === "server rejection" ? 1 : 0);
          expect(streamMocks.streamSimple).toHaveBeenCalledTimes(2);
        });
      });
    },
  );
  it("recovers a large response only after every PostgreSQL chunk commits", async () => {
    await withSessionState("native-pg-chunks", async ({ state, scope }) => {
      await withSelectedTranscriptReader(scope, async () => {
        const manager = await SessionManager.openAsync(scope, state.workspaceDir);
        const schema = getPostgresPhysicalFactsForPath(
          resolveSessionTranscriptDatabasePath(scope),
        )?.namespace;
        expect(schema).toBeTruthy();
        const cursor = new AgentDurableCursor(
          createNativeDurabilityJournal(manager, { runId: "chunks" }),
        );
        await cursor.request();
        await harness.client.query(`
          CREATE FUNCTION "${schema}".reject_native_chunk() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.event_json::jsonb->'data'->>'kind' = 'payload' AND
               NEW.event_json::jsonb->'data'->>'previous' IS NOT NULL THEN
              RAISE EXCEPTION 'injected partial native payload';
            END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER reject_native_chunk BEFORE INSERT ON "${schema}".transcript_events
          FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_native_chunk();
        `);
        const assistant = createAssistant(testModel, "🦞".repeat(2_100_000));
        expect(Buffer.byteLength(JSON.stringify(assistant))).toBeGreaterThan(8 * 1024 * 1024);
        await expect(cursor.response(assistant)).rejects.toThrow("Could not commit");
        const reopened = await SessionManager.openAsync(scope, state.workspaceDir);
        const journal = createNativeDurabilityJournal(reopened, { runId: "chunks" });
        expect(await journal.load()).toEqual({ phase: "request", batches: [] });
        await harness.client.query(
          `DROP TRIGGER reject_native_chunk ON "${schema}".transcript_events`,
        );
        await journal.commit({ kind: "response", assistant });
        const recovered = await SessionManager.openAsync(scope, state.workspaceDir);
        expect(await createNativeDurabilityJournal(recovered, { runId: "chunks" }).load()).toEqual({
          phase: "tools",
          batches: [{ assistant, started: [], terminal: [] }],
        });
      });
    });
  });
});

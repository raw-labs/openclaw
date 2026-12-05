import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getEnvironmentData } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { dropPostgresTestSchemas } from "../src/infra/postgres-sync/schema-cleanup.test-support.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import {
  connectRestartClient,
  readRestartTrace,
  restartModelConfig,
  restartProviderServer,
  restartResumeEnv,
  restartToolNames,
  writeRestartJsonText,
  writeRestartPlugin,
  writeRestartToolCalls,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;

const PLUGIN = "native-durable-proof";
const BASE_TOOLS = ["durable_first", "durable_held", "durable_tail"] as const;
const FINAL = "NATIVE_CHECKPOINT_RECOVERED";
const GENERIC_RESTART = "The Gateway restarted while you were working.";

for (const scenario of [
  "single crash",
  "recovery crash",
  "chaos repeated crashes",
  "user Stop",
  "reset",
  "delete",
] as const) {
  const chaos = scenario === "chaos repeated crashes";
  const TOOLS = chaos
    ? [...BASE_TOOLS, ...Array.from({ length: 5 }, (_, i) => `durable_chaos_${i}`)]
    : [...BASE_TOOLS];
  it.skipIf(process.platform === "win32")(
    `qualifies native tool-batch recovery through ${scenario}`,
    { timeout: chaos ? 360_000 : 180_000 },
    async ({ signal, onTestFailed }) => {
      const schemaPrefix = `nativeproof_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
      const retired = scenario === "user Stop" || scenario === "reset" || scenario === "delete";
      const failed = createDeferred<never>();
      void failed.promise.catch(() => {});
      let issued = false;
      let crashed = false;
      let sequence = 0;
      const resumedInputs: string[] = [];
      const resumedOutputs: Array<{ callId: string; output: string }> = [];
      let invocationTrace: string[] = [];
      const reservation = await reserveTestPortListener({
        offsets: [0],
        signal,
        createListener: () =>
          restartProviderServer(
            failed,
            async (_request, response, body) => {
              const ordinal = ++sequence;
              const reply = (text: string) =>
                body.stream === false
                  ? writeRestartJsonText(response, text, String(ordinal))
                  : writeOpenAiResponsesText(response, {
                      text,
                      messageId: `msg_native_${ordinal}`,
                      responseId: `resp_native_${ordinal}`,
                    });
              const tools = restartToolNames(body);
              // Session title generation is not an agent continuation.
              if (!tools.length) {
                reply("Native durability proof");
                return;
              }
              for (const name of TOOLS) {
                expect(tools).toContain(name);
              }
              if (!issued) {
                issued = true;
                writeRestartToolCalls(
                  response,
                  "resp_native_batch",
                  TOOLS.map((name) => ({
                    type: "function_call",
                    id: `fc_${name}`,
                    call_id: `call_${name}`,
                    name,
                    arguments: "{}",
                    status: "completed",
                  })),
                  { argumentEvent: "done" },
                );
                return;
              }
              expect(crashed).toBe(true);
              const input = JSON.stringify(body.input);
              resumedInputs.push(input);
              for (const item of (Array.isArray(body.input) ? body.input : []).filter(isRecord)) {
                if (item.type === "function_call_output" && resumedOutputs.length < 8) {
                  resumedOutputs.push({
                    callId: String(item.call_id).slice(0, 100),
                    output: (typeof item.output === "string"
                      ? item.output
                      : JSON.stringify(item.output)
                    ).slice(0, 800),
                  });
                }
              }
              // Boolean assertions keep the system prompt and whole provider input out of failures.
              expect(input.includes(GENERIC_RESTART), "generic restart prompt must be absent").toBe(
                false,
              );
              if (retired) {
                expect(
                  input.includes("NATIVE_DURABLE_NEW_TASK"),
                  "only the new user task may run",
                ).toBe(true);
              } else {
                expect(
                  input.includes("FIRST_COMMITTED_RESULT"),
                  "saved first result must remain",
                ).toBe(true);
                expect(
                  input.includes("TAIL_COMPLETED_RESULT"),
                  "only a completed tail has a result",
                ).toBe(scenario === "single crash");
                expect(
                  /unknown|interrupted/i.test(input),
                  "interrupted effects must remain uncertain",
                ).toBe(true);
              }
              reply(FINAL);
            },
            { ignoreAborted: true },
          ),
      });
      const model = buildMockOpenAiResponsesProvider(
        `http://127.0.0.1:${reservation.claim.port}/v1`,
      );
      const base = restartModelConfig(model, undefined, {
        experimental: { nativeDurability: true },
        compaction: { memoryFlush: { enabled: false } },
      });
      const instance = await createOpenClawTestInstance({
        name: "native-durable-crash",
        // Exercise the production Node Gateway even when Vitest itself runs on Bun.
        gatewayCommandPrefix: ["node"],
        signal,
        env: restartResumeEnv,
        config: {
          ...base,
          ...(connection
            ? { database: { engine: "postgres", postgres: { connection, schemaPrefix } } }
            : {}),
          update: { checkOnStart: false },
          browser: { enabled: false },
          discovery: { mdns: { mode: "off" } },
          tools: {
            profile: "minimal",
            alsoAllow: [...TOOLS],
            codeMode: false,
            toolSearch: false,
          },
        },
      });
      const pluginDir = instance.state.path("native-durable-proof-plugin");
      const tracePath = instance.state.path("native-durable-invocations.trace");
      await writeRestartPlugin(
        pluginDir,
        {
          id: PLUGIN,
          activation: { onStartup: true },
          contracts: { tools: [...TOOLS] },
          configSchema: { type: "object", additionalProperties: false, properties: {} },
        },
        `import { appendFile } from "node:fs/promises";
      const trace = (value) => appendFile(${JSON.stringify(tracePath)}, value + "\\n");
      export default { id: ${JSON.stringify(PLUGIN)}, register(api) {
        for (const [name, result] of ${JSON.stringify([
          [TOOLS[0], "FIRST_COMMITTED_RESULT"],
          [TOOLS[1], "HELD_RESULT_MUST_NOT_BE_RECONSTRUCTED"],
          [TOOLS[2], "TAIL_COMPLETED_RESULT"],
          ...TOOLS.slice(3).map((name) => [name, "CHAOS_RESULT_MUST_NOT_BE_RECONSTRUCTED"]),
        ])}) {
          api.registerTool({ name, label: name, description: "Native durable crash proof fixture.",
            executionMode: "sequential",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            async execute(_id, _args, signal) {
              await trace(name + ":invoked");
              await trace(name + ":effect");
              if ((${JSON.stringify(chaos)} && name !== ${JSON.stringify(TOOLS[0])}) ||
                  name === ${JSON.stringify(TOOLS[1])} ||
                  (${JSON.stringify(scenario)} === "recovery crash" && name === ${JSON.stringify(TOOLS[2])})) {
                await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
              }
              return { content: [{ type: "text", text: result }], details: {} };
            }
          });
        }
      } };`,
      );
      await instance.state.writeConfig({
        ...JSON.parse(await readFile(instance.configPath, "utf8")),
        plugins: {
          enabled: true,
          allow: [PLUGIN, "openai"],
          load: { paths: [pluginDir] },
          slots: { memory: "none" },
          entries: { [PLUGIN]: { enabled: true } },
        },
      });
      let client: GatewayClient | undefined;
      onTestFailed(() => {
        process.stderr.write(
          `native durable proof diagnostics: ${JSON.stringify({ resumedOutputs, invocationTrace })}\n${instance.logs()}`,
        );
      });
      const sessionKey = "agent:main:dashboard:native-durable-proof";
      await runQaGatewayFixture(
        async () => {
          await instance.startGateway();
          client = await connectRestartClient(instance, {}, signal);
          await client.request("sessions.create", { key: sessionKey, agentId: "main" });
          const { runId } = await client.request<{ runId: string }>(
            "chat.send",
            {
              sessionKey,
              message: "NATIVE_DURABLE_ORDERED_TOOL_TASK",
              idempotencyKey: randomUUID(),
              deliver: false,
            },
            { expectFinal: false },
          );
          await vi.waitFor(
            async () => {
              await Promise.race([failed.promise, Promise.resolve()]);
              expect(await readRestartTrace(tracePath)).toEqual([
                "durable_first:invoked",
                "durable_first:effect",
                "durable_held:invoked",
                "durable_held:effect",
              ]);
            },
            { timeout: 30_000 },
          );
          if (scenario === "delete") {
            expect(
              await client.request("sessions.delete", { key: sessionKey, deleteTranscript: true }),
            ).toMatchObject({ deleted: true });
          } else if (scenario === "reset") {
            expect(await client.request("sessions.reset", { key: sessionKey })).toMatchObject({
              ok: true,
            });
          } else if (scenario === "user Stop") {
            await client.request("chat.abort", { sessionKey, runId });
            await vi.waitFor(
              async () => {
                const history = await client!.request<{ sessionInfo: { hasActiveRun: boolean } }>(
                  "chat.history",
                  { sessionKey },
                );
                expect(history.sessionInfo.hasActiveRun).toBe(false);
              },
              { timeout: 15_000 },
            );
          }
          await instance.crashGateway();
          await client.stopAndWait();
          client = undefined;
          crashed = true;
          await instance.startGateway();
          client = await connectRestartClient(instance, {}, signal);
          if (scenario === "recovery crash" || chaos) {
            // Every restart reaches one new uncertain effect. No fixture deduplicates calls.
            for (let count = 3; count <= (chaos ? TOOLS.length : 3); count++) {
              await vi.waitFor(
                async () => {
                  await Promise.race([failed.promise, Promise.resolve()]);
                  expect(await readRestartTrace(tracePath)).toEqual(
                    TOOLS.slice(0, count).flatMap((name) => [`${name}:invoked`, `${name}:effect`]),
                  );
                },
                { timeout: 30_000 },
              );
              await instance.crashGateway();
              await client.stopAndWait();
              client = undefined;
              await instance.startGateway();
              client = await connectRestartClient(instance, {}, signal);
            }
          } else if (retired) {
            if (scenario === "delete") {
              await client.request("sessions.create", { key: sessionKey, agentId: "main" });
            }
            await client.request(
              "chat.send",
              {
                sessionKey,
                message: "NATIVE_DURABLE_NEW_TASK",
                idempotencyKey: randomUUID(),
                deliver: false,
              },
              { expectFinal: false },
            );
          }
          await vi.waitFor(
            async () => {
              await Promise.race([failed.promise, Promise.resolve()]);
              expect(resumedInputs).toHaveLength(1);
            },
            { timeout: 30_000 },
          );
          await vi.waitFor(
            async () => {
              await Promise.race([failed.promise, Promise.resolve()]);
              const history = await client!.request<{ messages: unknown[] }>("chat.history", {
                sessionKey,
              });
              expect(JSON.stringify(history.messages).split(FINAL)).toHaveLength(2);
            },
            { timeout: 15_000 },
          );
          expect(resumedInputs).toHaveLength(1);
          // Invocation counts are independent from effects; the fixture has no deduplication.
          expect(await readRestartTrace(tracePath)).toEqual(
            (retired ? TOOLS.slice(0, 2) : TOOLS).flatMap((name) => [
              `${name}:invoked`,
              `${name}:effect`,
            ]),
          );
          if (connection && !retired) {
            const database = new Client({ connectionString: connection });
            await database.connect();
            try {
              const schemas = await database.query<{ table_schema: string }>(
                "SELECT table_schema FROM information_schema.tables WHERE table_name = 'transcript_events' AND starts_with(table_schema, $1)",
                [`${schemaPrefix}_`],
              );
              expect(schemas.rows.length).toBeGreaterThan(0);
              let records = 0;
              for (const { table_schema: schema } of schemas.rows) {
                const result = await database.query<{ count: string }>(`
                  SELECT count(*) FROM "${schema}".transcript_events
                  WHERE event_json::jsonb->>'customType' = 'openclaw.native-harness-checkpoint'
                `);
                records += Number(result.rows[0]!.count);
              }
              expect(records).toBeGreaterThan(0);
            } finally {
              await database.end();
            }
          }
        },
        async () => {
          // Capture diagnostics before instance.cleanup removes its isolated state.
          invocationTrace = (await readRestartTrace(tracePath)).slice(0, 24);
        },
        () => client?.stopAndWait(),
        instance.cleanup,
        async () => {
          if (connection) {
            const database = new Client({ connectionString: connection });
            await database.connect();
            try {
              await dropPostgresTestSchemas(database, schemaPrefix);
            } finally {
              await database.end();
            }
          }
        },
        () => reservation.listener.closeAllConnections(),
        reservation.releaseListener,
        reservation.claim.release,
      );
    },
  );
}

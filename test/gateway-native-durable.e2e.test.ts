import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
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

const PLUGIN = "native-durable-proof";
const TOOLS = ["durable_first", "durable_held", "durable_tail"] as const;
const FINAL = "NATIVE_CHECKPOINT_RECOVERED";
const GENERIC_RESTART = "The Gateway restarted while you were working.";

it.skipIf(process.platform === "win32")(
  "recovers the native tool cursor after SIGKILL without replaying effects or asking the model to reconstruct it",
  { timeout: 180_000 },
  async ({ signal, onTestFailed }) => {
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
            expect(input.includes("FIRST_COMMITTED_RESULT"), "saved first result must remain").toBe(
              true,
            );
            expect(input.includes("TAIL_COMPLETED_RESULT"), "unstarted tail must complete").toBe(
              true,
            );
            expect(
              /unknown|interrupted/i.test(input),
              "held call must have an uncertain outcome",
            ).toBe(true);
            reply(FINAL);
          },
          { ignoreAborted: true },
        ),
    });
    const model = buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`);
    const base = restartModelConfig(model, undefined, {
      experimental: { nativeDurability: true },
      compaction: { memoryFlush: { enabled: false } },
    });
    const instance = await createOpenClawTestInstance({
      name: "native-durable-crash",
      signal,
      env: restartResumeEnv,
      config: {
        ...base,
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
        ])}) {
          api.registerTool({ name, label: name, description: "Native durable crash proof fixture.",
            executionMode: "sequential",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            async execute() {
              await trace(name + ":invoked");
              await trace(name + ":effect");
              if (name === ${JSON.stringify(TOOLS[1])}) await new Promise(() => {});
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
        await client.request("chat.send", {
          sessionKey,
          message: "NATIVE_DURABLE_ORDERED_TOOL_TASK",
          idempotencyKey: randomUUID(),
          deliver: false,
        });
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
        await instance.crashGateway();
        await client.stopAndWait();
        client = undefined;
        crashed = true;
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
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
          TOOLS.flatMap((name) => [`${name}:invoked`, `${name}:effect`]),
        );
      },
      async () => {
        // Capture diagnostics before instance.cleanup removes its isolated state.
        invocationTrace = (await readRestartTrace(tracePath)).slice(0, 24);
      },
      () => client?.stopAndWait(),
      instance.cleanup,
      () => reservation.listener.closeAllConnections(),
      reservation.releaseListener,
      reservation.claim.release,
    );
  },
);

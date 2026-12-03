import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  applyInternalAgentTransition,
  parseInternalAgentTransition,
  type InternalAgentCheckpoint,
  type InternalAgentTransition,
} from "../../../packages/agent-core/src/agent-durability.js";
import type { InternalAgentDurability } from "../../../packages/agent-core/src/internal-hooks.js";
import { isAgentRunRestartAbortReason } from "../../agents/run-termination.js";
import type { SessionManager } from "../../agents/sessions/session-manager.js";
import { sameSessionTranscriptTargetBinding } from "./transcript-target-binding.js";
import { SessionTranscriptWriterClaimReboundError } from "./transcript-write-context.js";

const CUSTOM_TYPE = "openclaw.native-harness-checkpoint";
// Chunk serialized response payloads, not accumulated execution state. Each chunk
// is at most 256 KiB UTF-8 (a UTF-16 code unit needs at most three UTF-8 bytes).
const PAYLOAD_CHARS = 64 * 1024;
type Link = { id: string; runId: string };

/** A single initial format: request, response, start, terminal, complete and payload
 * records. Earlier unpublished snapshot/delta formats intentionally fail closed. */
export function createNativeDurabilityJournal(
  manager: SessionManager,
  run: { runId: string; recoverRunId?: string },
): InternalAgentDurability {
  const sessionId = manager.getSessionId();
  const target = manager.getSessionTarget();
  let previous: Link | null = null;
  let committed = false;
  const assertCurrent = () => {
    if (
      sessionId !== manager.getSessionId() ||
      !sameSessionTranscriptTargetBinding(target, manager.getSessionTarget())
    ) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
  };
  const read = (id: string) => {
    const entry = manager.getEntry(id);
    if (
      !entry ||
      entry.type !== "custom" ||
      entry.customType !== CUSTOM_TYPE ||
      !isRecord(entry.data) ||
      entry.data.format !== 1 ||
      entry.data.sessionId !== sessionId ||
      typeof entry.data.runId !== "string"
    ) {
      throw new Error("Unsupported or incomplete native execution journal; recovery stopped.");
    }
    return entry.data;
  };
  return {
    preserveOnAbort: isAgentRunRestartAbortReason,
    async load() {
      assertCurrent();
      // Traverse the selected ancestry lazily, stopping at this response's request
      // boundary. Do not copy/scan the whole historical branch to find checkpoints.
      let id = manager.getLeafId();
      const events: InternalAgentTransition[] = [];
      let expected: Link | null = null;
      let latest: Link | null = null;
      const visited = new Set<string>();
      while (id) {
        if (visited.has(id)) {
          throw new Error("Cyclic native execution journal");
        }
        visited.add(id);
        const entry = manager.getEntry(id);
        if (!entry) {
          throw new Error("Missing native execution ancestry; recovery stopped.");
        }
        if (entry.type === "reset" || entry.type === "compaction") {
          break;
        }
        if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
          const data = entry.data;
          // Copied context is never a source session's live computation.
          if (!latest && isRecord(data) && data.sessionId !== sessionId) {
            return undefined;
          }
          const record = read(id);
          if (record.kind !== "payload") {
            if (!latest) {
              const expectedRunId = committed ? run.runId : (run.recoverRunId ?? run.runId);
              if (record.runId !== expectedRunId) {
                return undefined;
              }
              latest = { id, runId: record.runId as string };
            } else if (!expected || expected.id !== id || expected.runId !== record.runId) {
              throw new Error("Incomplete native execution journal chain; recovery stopped.");
            }
            let event: InternalAgentTransition;
            if (record.kind === "response") {
              if (!Array.isArray(record.payload) || !record.payload.length) {
                throw new Error("Missing native response payload");
              }
              const chunks: string[] = [];
              let prior: string | null = null;
              for (const chunkId of record.payload) {
                if (typeof chunkId !== "string") {
                  throw new Error("Invalid native payload reference");
                }
                const chunk = read(chunkId);
                if (
                  chunk.kind !== "payload" ||
                  chunk.runId !== record.runId ||
                  chunk.previous !== prior ||
                  typeof chunk.text !== "string" ||
                  chunk.text.length > PAYLOAD_CHARS
                ) {
                  throw new Error("Incomplete native response payload");
                }
                chunks.push(chunk.text);
                prior = chunkId;
              }
              event = parseInternalAgentTransition({
                kind: "response",
                assistant: JSON.parse(chunks.join("")),
              });
            } else {
              event = parseInternalAgentTransition(record);
            }
            events.push(event);
            if (event.kind === "request") {
              if (record.previous !== null) {
                throw new Error("Invalid native request boundary");
              }
              let state: InternalAgentCheckpoint | undefined;
              for (const fact of events.toReversed()) {
                state = applyInternalAgentTransition(state, fact);
              }
              previous = latest;
              return state;
            }
            if (
              !isRecord(record.previous) ||
              typeof record.previous.id !== "string" ||
              typeof record.previous.runId !== "string"
            ) {
              throw new Error("Missing native execution request boundary");
            }
            expected = { id: record.previous.id, runId: record.previous.runId };
          }
        }
        id = entry.parentId;
      }
      if (latest) {
        throw new Error("Incomplete native execution journal chain; recovery stopped.");
      }
      return undefined;
    },
    async commit(event) {
      assertCurrent();
      const append = (data: Record<string, unknown>) =>
        manager.appendCustomEntryAsync(CUSTOM_TYPE, {
          format: 1,
          sessionId,
          runId: run.runId,
          ...data,
        });
      let encoded: Record<string, unknown> = event;
      if (event.kind === "response") {
        // Serialize only this newly admitted fragment. A crash during chunk writes
        // leaves unreachable payload records, never an executable partial response.
        const json = JSON.stringify(event.assistant);
        const payload: string[] = [];
        for (let offset = 0; offset < json.length; offset += PAYLOAD_CHARS) {
          const id = await append({
            kind: "payload",
            previous: payload.at(-1) ?? null,
            text: json.slice(offset, offset + PAYLOAD_CHARS),
          });
          payload.push(id);
        }
        encoded = { kind: "response", payload };
      }
      const id = await append({ ...encoded, previous: event.kind === "request" ? null : previous });
      previous = { id, runId: run.runId };
      committed = true;
    },
  };
}

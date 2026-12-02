import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parseInternalAgentCheckpoint } from "../../../packages/agent-core/src/agent-durability.js";
import type { InternalAgentDurability } from "../../../packages/agent-core/src/internal-hooks.js";
import { isAgentRunRestartAbortReason } from "../../agents/run-termination.js";
import { sessionManagerReadTranscriptBranch } from "../../agents/sessions/session-manager-view-types.js";
import type { SessionManager } from "../../agents/sessions/session-manager.js";
import { sameSessionTranscriptTargetBinding } from "./transcript-target-binding.js";
import { SessionTranscriptWriterClaimReboundError } from "./transcript-write-context.js";

const NATIVE_DURABILITY_CUSTOM_TYPE = "openclaw.native-harness-checkpoint";

/** Transcript owner binds checkpoint envelopes to the writer and original run.
 * Agent callers consume the journal, rather than compare transcript identities. */
export function createNativeDurabilityJournal(
  manager: SessionManager,
  run: { runId: string; recoverRunId?: string },
): InternalAgentDurability {
  const sessionId = manager.getSessionId();
  const target = manager.getSessionTarget();
  let committed = false;
  let previous: { id: string; batches: { started: number; terminal: number }[] } | undefined;
  const assertCurrent = () => {
    if (
      sessionId !== manager.getSessionId() ||
      !sameSessionTranscriptTargetBinding(target, manager.getSessionTarget())
    ) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
  };
  return {
    preserveOnAbort: isAgentRunRestartAbortReason,
    async load() {
      assertCurrent();
      const branch = manager[sessionManagerReadTranscriptBranch]();
      const entry = branch.findLast(
        (candidate) =>
          candidate.type === "reset" ||
          candidate.type === "compaction" ||
          (candidate.type === "custom" && candidate.customType === NATIVE_DURABILITY_CUSTOM_TYPE),
      );
      if (entry?.type !== "custom") {
        return undefined;
      }
      if (
        !isRecord(entry.data) ||
        typeof entry.data.sessionId !== "string" ||
        typeof entry.data.runId !== "string"
      ) {
        throw new Error("Invalid native harness checkpoint envelope; recovery stopped.");
      }
      // A fork can copy context, but never inherits the source's live computation.
      if (entry.data.sessionId !== sessionId) {
        return undefined;
      }
      const expectedRunId = committed ? run.runId : (run.recoverRunId ?? run.runId);
      if (entry.data.runId !== expectedRunId) {
        return undefined;
      }
      // Walk only the current run's chain. Missing records or a lifecycle boundary
      // stop recovery rather than turn a lost start intent into an unstarted call.
      const deltas: Record<string, unknown>[] = [];
      let current = entry;
      let index = branch.indexOf(entry);
      while (
        isRecord(current.data) &&
        isRecord(current.data.checkpoint) &&
        current.data.checkpoint.version === 2
      ) {
        const delta = current.data.checkpoint;
        if (typeof delta.previous !== "string" || !Array.isArray(delta.batches)) {
          throw new Error("Malformed native harness checkpoint delta; recovery stopped.");
        }
        deltas.push(delta);
        let parent: typeof current | undefined;
        while (--index >= 0) {
          const candidate = branch[index];
          if (!candidate || candidate.type === "reset" || candidate.type === "compaction") {
            break;
          }
          if (
            candidate.type === "custom" &&
            candidate.customType === NATIVE_DURABILITY_CUSTOM_TYPE
          ) {
            parent = candidate;
            break;
          }
        }
        if (
          !parent ||
          parent.id !== delta.previous ||
          !isRecord(parent.data) ||
          parent.data.sessionId !== sessionId ||
          parent.data.runId !== expectedRunId
        ) {
          throw new Error("Incomplete native harness checkpoint chain; recovery stopped.");
        }
        current = parent;
      }
      if (!isRecord(current.data)) {
        throw new Error("Invalid native harness checkpoint envelope; recovery stopped.");
      }
      const checkpoint = structuredClone(parseInternalAgentCheckpoint(current.data.checkpoint));
      for (const delta of deltas.toReversed()) {
        if (checkpoint.phase === "complete" || !Array.isArray(delta.batches)) {
          throw new Error("Invalid native harness checkpoint transition; recovery stopped.");
        }
        for (const change of delta.batches) {
          if (
            !isRecord(change) ||
            !Number.isInteger(change.index) ||
            typeof change.index !== "number" ||
            change.index < 0 ||
            !Array.isArray(change.started) ||
            !change.started.every((id) => typeof id === "string") ||
            !Array.isArray(change.terminal) ||
            !change.terminal.every((id) => typeof id === "string")
          ) {
            throw new Error("Malformed native harness batch delta; recovery stopped.");
          }
          if (change.index === checkpoint.batches.length && change.assistant !== undefined) {
            const parsed = parseInternalAgentCheckpoint({
              version: 1,
              phase: "tools",
              batches: [
                {
                  assistant: change.assistant,
                  started: change.started,
                  terminal: change.terminal,
                },
              ],
            });
            if (parsed.phase !== "complete") {
              checkpoint.batches.push(...structuredClone(parsed.batches));
            }
          } else {
            const batch = checkpoint.batches[change.index];
            if (!batch || change.assistant !== undefined) {
              throw new Error("Invalid native harness batch reference; recovery stopped.");
            }
            batch.started.push(...change.started);
            batch.terminal.push(...change.terminal);
          }
        }
        checkpoint.phase = "tools";
      }
      return checkpoint;
    },
    async commit(checkpoint) {
      assertCurrent();
      // Capture before the async writer yields; callers may advance another tool batch.
      // Request/completion records are independent anchors. Within a response,
      // persist arguments once and only append newly started/terminal call IDs.
      const saved = previous;
      const encoded =
        saved && checkpoint.phase === "tools"
          ? {
              version: 2,
              previous: saved.id,
              batches: checkpoint.batches.flatMap((batch, index) => {
                const prior = saved.batches[index];
                const started = batch.started.slice(prior?.started ?? 0);
                const terminal = batch.terminal.slice(prior?.terminal ?? 0);
                return !prior || started.length || terminal.length
                  ? [
                      {
                        index,
                        ...(!prior ? { assistant: batch.assistant } : {}),
                        started,
                        terminal,
                      },
                    ]
                  : [];
              }),
            }
          : checkpoint;
      const data = structuredClone({ sessionId, runId: run.runId, checkpoint: encoded });
      const id = await manager.appendCustomEntryAsync(NATIVE_DURABILITY_CUSTOM_TYPE, data);
      previous =
        checkpoint.phase === "complete"
          ? undefined
          : {
              id,
              batches: checkpoint.batches.map((batch) => ({
                started: batch.started.length,
                terminal: batch.terminal.length,
              })),
            };
      committed = true;
    },
  };
}

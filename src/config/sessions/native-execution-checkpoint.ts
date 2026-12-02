import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parseInternalAgentCheckpoint } from "../../../packages/agent-core/src/agent-durability.js";
import type { InternalAgentDurability } from "../../../packages/agent-core/src/internal-hooks.js";
import { isAgentRunRestartAbortReason } from "../../agents/run-termination.js";
import { sessionManagerReadTranscriptBranch } from "../../agents/sessions/session-manager-view-types.js";
import type { SessionManager } from "../../agents/sessions/session-manager.js";
import { sameSessionTranscriptTargetBinding } from "./transcript-target-binding.js";
import { SessionTranscriptWriterClaimReboundError } from "./transcript-write-context.js";

export const NATIVE_DURABILITY_CUSTOM_TYPE = "openclaw.native-harness-checkpoint";

/** Transcript owner binds checkpoint envelopes to the writer and original run.
 * Agent callers consume the journal, rather than compare transcript identities. */
export function createNativeDurabilityJournal(
  manager: SessionManager,
  run: { runId: string; recoverRunId?: string },
): InternalAgentDurability {
  const sessionId = manager.getSessionId();
  const target = manager.getSessionTarget();
  let committed = false;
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
      return parseInternalAgentCheckpoint(entry.data.checkpoint);
    },
    async commit(checkpoint) {
      assertCurrent();
      // Capture before the async writer yields; callers may advance another tool batch.
      const data = structuredClone({ sessionId, runId: run.runId, checkpoint });
      await manager.appendCustomEntryAsync(NATIVE_DURABILITY_CUSTOM_TYPE, data);
      committed = true;
    },
  };
}

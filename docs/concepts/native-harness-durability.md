---
summary: "Opt-in recovery of interrupted native tool batches after a Gateway restart"
title: "Native tool-batch recovery"
read_when:
  - Testing agent recovery after a Gateway crash
---

## Scope

OpenClaw can checkpoint its built-in model and tool loop so a Gateway restart
recovers the interrupted batch instead of asking the model to reconstruct it.
This feature is experimental and off by default. Test it with isolated state
before using it for important work. Other harnesses are unchanged.

```json5
{
  agents: {
    defaults: {
      experimental: { nativeDurability: true },
    },
  },
}
```

## Recovery contract

The loop records the current inference boundary, assistant fragments,
tool-start intents, and terminal outcome. Versioned
`openclaw.native-harness-checkpoint` custom transcript entries use the existing
per-agent session writer. They are not model-visible conversation messages and
retain only the current response's execution state, not the full conversation.

Structured restart provenance and the original run/session binding select the
checkpoint. Sessions without a matching checkpoint keep the existing restart
behavior. Ordinary new prompts do not resume an earlier computation.

On recovery:

- Committed tool results are reused from the transcript. Synthetic history-repair
  placeholders do not count as evidence that a tool ran.
- Calls with no committed start intent can execute through normal tool preparation
  and the recovered turn's admitted policy.
- A started call with no saved result produces an interrupted, unknown outcome.
  It is not automatically repeated, even if it is usually read-only.
- Interrupted inference can require a new, billable provider request. The original
  HTTP stream is not restored.
- Saved terminal answers can be recovered without regenerating them. Delivery
  remains the responsibility of the existing reply owner.

Each streamed assistant fragment is saved before its tools can execute, including
when asynchronous batches overlap. Required checkpoint failures stop execution
and provider fallback rather than admitting effects without a saved boundary.

## Limits

This feature recovers native tool batches, not every suspended workflow:

- Pending approvals from an earlier Gateway epoch are still canceled by the
  approval owner. Approval and question waits are not restored by this cursor.
- Running children do not gain independent restart recovery.
- Running Code Mode scripts are not resumed midway or blindly rerun.
- A crash after an external effect but before its result is saved can leave the
  outcome unknown. Checkpoints do not guarantee exactly-once external effects.

## Storage and lifecycle

There is no new database, table, or schema-version bump. Checkpoints use the
existing transcript writer, storage binding, backup and deletion owners.
Forks cannot adopt a source session's live cursor. Reset boundaries retire earlier
cursors. Incognito sessions do not install the journal. Ordinary user Stop closes
the cursor; restart/handoff aborts retain its last execution boundary.

Snapshots are capped at 8 MiB. Exceeding the limit stops execution before another
effect rather than truncating tool arguments. Each transition appends a snapshot;
large batches therefore increase storage and writer work. Historical snapshots
follow existing session retention. Long-session storage and latency need further
qualification before a default rollout.

Disabling the feature or running an older binary loses checkpoint-driven recovery;
generic transcript recovery is not equivalent. Retain a verified state backup and
its matching binary before testing an upgrade or rollback.

## Verification

Package tests exercise the native loop with fixed provider streams. Session tests
reopen SQLite-backed transcripts and resume through the native session API. A
real-process test kills an isolated Gateway during a tool effect and checks the
recovered batch, invocation counts, provider input, and stored final reply.

These are scripted-provider tests, not live model or OAuth qualification. Repeated
recovery crashes, lifecycle changes, final-delivery crash boundaries, remote
workers, and upgrade/retention/performance behavior need additional qualification.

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
Forks cannot adopt a source session's live cursor. Reset and compaction boundaries
retire earlier cursors; recovery then uses the existing history-reconciliation
path unless there is a later matching checkpoint. Incognito sessions do not install the journal. Ordinary user Stop closes
the cursor; restart/handoff aborts retain its last execution boundary.

The in-memory execution checkpoint is capped at 8 MiB, not per session.
Exceeding the limit stops execution before another effect rather than truncating
tool arguments. Within a response, the journal stores each assistant fragment and
its arguments once, then appends small changes containing batch indexes and newly
started or terminal call IDs. Each change links to the previous checkpoint entry;
recovery refuses a missing link rather than treat an uncertain call as unstarted.
Request and completion records are independent recovery anchors. The first commit
in a recovered run also establishes a new anchor under that run's identity.

These versioned custom entries still use the existing transcript schema. The
reader accepts earlier full-snapshot checkpoints as well as linked changes.
An earlier experimental binary that only understands full snapshots cannot resume
the newer changes; it fails closed. Retirement and disabling do not delete old
records; all records follow existing session retention. This reduces repeated
payloads, not the number of required intent-before-effect commits. In-memory
checkpoint cloning and size checks still operate on the full execution state.

The PR records before/after measurements from the SQLite-backed fixture with 100
sequential no-op calls and 1 KiB arguments per call. Checkpoint JSON bytes measure
serialized checkpoint entries, not total storage writes or retained database size.
Database/WAL growth includes allocation and other transcript writes. Fixture timings
are not production latency guarantees. Long-session capacity and retention still
need evaluation before enabling this by default.

Disabling the feature loses checkpoint-driven recovery; generic transcript
recovery is not equivalent. A pre-feature binary also rejects the
`nativeDurability` config key, even when it is `false`: **remove that key before
rolling back**. Unknown checkpoint custom entries remain ordinary retained
transcript metadata for the older binary. No stronger recovery guarantee carries
across that rollback. Retain a verified state backup and its matching binary.

## Verification

Package tests exercise the native loop with fixed provider streams. Session tests
reopen SQLite-backed transcripts and resume through the native session API. A
real-process test kills an isolated Gateway during a tool effect and checks the
recovered batch, invocation counts, provider input, and stored final reply.

The scoped qualification includes another process crash during recovery, an
acknowledged Stop followed by restart, reset/deletion followed by restart,
SQLite reopen after compaction, new prompts with recording disabled or enabled,
and checkpoint-size rejection before effects. The PR records the exact process
and binary-exchange evidence actually run.

These are scripted-provider tests, not live model or OAuth qualification. Crashes
at every possible delivery boundary, host reboot, remote workers, other platforms,
and a complete release-version/long-session performance matrix are not covered.
This remains opt-in native tool-batch recovery, not a default-on rollout.

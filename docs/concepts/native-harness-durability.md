---
summary: "Experimental checkpoint recovery for OpenClaw's own model and tool loop"
title: "Native harness durability experiment"
read_when:
  - Testing native agent recovery after a Gateway crash
---

## Scope

This fork experiment adds checkpoints to OpenClaw's own agent loop. It does not
embed Pi Durable, change Codex execution, or serialize JavaScript stacks.
It is off by default. Use isolated state, not a production Gateway.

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

The loop records the current inference boundary, committed assistant fragments,
tool-start intents, and terminal outcome. The existing per-agent session writer
stores versioned `openclaw.native-harness-checkpoint` custom transcript entries.
These entries are not model-visible conversation messages. They retain only the
current response's execution state, not another copy of the full conversation.

The original run ID and session generation bind recovery. Gateway restart inputs
select native recovery through structured provenance, not by recognizing prompt
text. An installed checkpoint takes precedence over submitting the generic
restart prompt to the model. Sessions without a matching checkpoint keep the
existing restart behavior.

On recovery:

- Committed tool results are reused from the transcript.
- Selected calls that have no committed start intent can execute through current
  tool preparation and policy.
- A started call with no saved result produces an interrupted, unknown outcome.
  It is not automatically repeated, even if it is usually read-only.
- An interrupted inference request can be issued again. This is a new provider
  request and can incur another charge; it is not restoration of the HTTP stream.
- Saved terminal answers can be projected without regenerating them.

Each streamed assistant fragment is saved before its tools can execute. A cursor
must retain all outstanding fragments when asynchronous tool batches overlap.
Failure to commit a required checkpoint stops execution rather than admitting
an effect without its receipt.

## Important limits

This is not yet a Pi Durable equivalence claim.

- **Approvals:** the existing approval owner cancels pending approvals from an
  earlier Gateway epoch. This experiment's generic cursor does not turn those
  decisions into durable parked computations. Selective approval adoption and
  stable decision signals require a separate integration with that owner.
- **Questions:** the question manager retains process-local callbacks. These
  are not restored by saving a loop cursor.
- **Code Mode:** a running cell is an unsafe tool operation. Recovery does not
  rerun the whole script to reach its previous instruction. Existing nested
  operation receipts can help explain effects, but the interpreter is not
  checkpointed.
- **Children:** existing child discovery, cancellation, and result delivery
  remain authoritative. A native cursor alone does not make every running child
  independently restartable.
- **External effects:** a process can crash after a remote effect and before its
  result is saved. Neither this experiment nor its Pi reference can promise
  exactly-once arbitrary effects.

## Storage and lifecycle

There is no new database, table, or schema-version bump. Checkpoints use the
existing asynchronous transcript writer, generation checks, backup and deletion
owners. The new interpretation of custom entries is nevertheless a change in
durability semantics. Its experimental design was explicitly authorized by the
fork maintainer on December 2, 2026.

Forks must not adopt a copied source session's live cursor. Reset boundaries
retire earlier cursors. Incognito sessions do not install this journal. New
foreground prompts start a new cursor; explicit restart recovery is distinct
from an ordinary conversation continuation.

Checkpoint snapshots are bounded to 8 MiB. Exceeding that limit fails before
another effect rather than truncating executable arguments. Each transition
appends a current-response snapshot; large tool batches therefore increase
transcript storage and writer work. Historical snapshots follow existing session
retention rather than a new independent cleanup service. Storage and latency
qualification for long sessions remains necessary before a default rollout.

Disabling the experiment or running an older binary loses checkpoint-driven
recovery; generic transcript recovery is not equivalent. For a reproducible
rollback, retain a verified pre-experiment state backup and its matching binary.

## Verification

Package tests exercise the real native loop with fixed provider streams. Session
tests reopen the actual SQLite-backed transcript and resume through the native
session API. These are scripted-provider tests, not live model qualification.
The PR's Evidence section records the checks actually run and any process-crash,
approval, worker, upgrade, compaction, and delivery gaps. Planned tests are not
proof of those guarantees.

The architecture is informed by the MIT-licensed Pi Durable generation/tool task
state machines. This experiment reimplements boundaries in OpenClaw's existing
owners rather than installing a second runtime or scheduler.

---
name: command-queues
description: Coordinate local commands, recover named resource slots, and resume ticketed waits with qlock.
---

Take the command, queue policy and authorization from the application repository or the user. qlock coordinates commands on one machine.

## Select the queue

```text
Local command needs serialization
  |
  +-- destination-branch merge --> --merge-target BRANCH
  |
  +-- named resource pool ------> --resource NAME or hold NAME
  |
  +-- other shared resource ----> --lock ABSOLUTE_PATH
```

Use one selector. For a command queue, use the same absolute lock path as the other participants, on a local filesystem, and preserve active queue storage. Different resolved paths create independent queues. For a merge queue, read [merge queues](references/merge-queues.md) with `qlock skills file command-queues references/merge-queues.md` before executing.

## Named pools and recovery

Use `qlock status [NAME] --json` to inspect the database path, grants, FIFO waiters and recent takeovers. All callers must share the same state root. Declare capacity once with `--slots N` (default 1); change it only when idle. Slots start at zero.

- One foreground operation: `qlock exec --resource NAME -w 60 -- COMMAND`. Read `QLOCK_RESOURCE`, `QLOCK_SLOT` and `QLOCK_TOKEN` in the child. Only the direct child is tracked. A crash with unverifiable or live work keeps the slot occupied. Never detach work. A named timeout abandons the wait; no `--ticket` or `--urgent`.
- Multiple operations: set a distinct `QLOCK_OWNER` or supply `--owner ID`. Run `qlock hold NAME --reason TEXT -w 60 --json` and save the returned token. Sessions never expire automatically. Use `qlock check NAME --token T --json` before work, `qlock report NAME --token T --status TEXT` for progress, and `qlock release NAME --token T` only after cleanup. Never look up a replacement token to finish stale work.
- Explicit recovery: `qlock take NAME --expect OBSERVED_TOKEN --reason TEXT --json` displaces that exact grant, even a live command or interrupted recovery. It does not stop processes. Save the new token. Serialize actions per slot; under that exclusion check the new owner/token before touching predecessor state. Reconcile external work, then `qlock activate NAME --token NEW_TOKEN`. Leave an unsafe slot `recovering`.

## Execute in the foreground

Read `qlock exec --help` for execution and resumption syntax. Use a bounded queue wait; it bounds admission, not the child's runtime. Keep the child in the foreground for the entire protected operation: detached work outlives the lock.

## Resume a ticketed wait (--lock or --merge-target)

On a reported queue timeout, resume promptly with the ticket, same resolved queue and intended command; the child has not started. Keep that ticket across repeated waits. If qlock reports it gone, deliberately rejoin if work remains. Inspect an already-running ticket before attempting more work. `qlock exec --help` owns exit codes, diagnostics and ticket-expiry details.

## Inspect without admitting work

Use `qlock status --help` to inspect the selected queue. Even a `free` response is only an observation; `exec` claims admission.

Completion means the foreground child exited successfully, not that a ticket was created or became ready.

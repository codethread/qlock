# qlock

Ticketed local command locking for agents and shells, implemented in TypeScript on Bun. Commands sharing a lock run one at a time, in arrival order; urgent tickets take the next unreserved turn.

## Install

### Homebrew

```sh
brew tap oven-sh/bun
brew tap codethread/qlock https://github.com/codethread/qlock.git
brew install codethread/qlock/qlock
brew test codethread/qlock/qlock
```

The formula builds from source with Bun.

### From source

Install [mise](https://mise.jdx.dev), clone the repository, review its `mise.toml`, then run the default bootstrap:

```sh
git clone https://github.com/codethread/qlock.git
cd qlock
mise trust
mise run
bun run install:bin
qlock --help
```

`mise run` (also available as `mise run bootstrap`) selects the exact Bun version, installs dependencies from the frozen lockfile, generates `CHANGELOG.md` from `changelog.json`, and builds qlock. Re-running it is safe. To perform those build steps directly, use `bun install --frozen-lockfile`, `bun run changelog:generate`, and `bun run build`.

The shared `@codethread/cli-changelog` dependency is pinned to upstream commit `c457e0a28686ce6349ce0956b1375635d53148d8`, which provides the Markdown renderer. Source, CI and Homebrew builds use the same committed root lockfile.

The build writes `dist/qlock` and bundles the shared changelog library. Installation copies it to `~/.local/bin/qlock`; put that directory on `PATH`. An existing symlink is replaced without altering its target. Building alone leaves installed commands untouched.

Bun is required for building. The executable runs on the build host's Unix-like platform without a separate Bun installation. Merge queues require Git. Running qlock itself needs no project setup, configuration, tracker, daemon, Bash, `flock` or `shasum`.

## Named resources

Use a named pool when commands and multi-command sessions need the same slots. These pools are separate from `--lock` and `--merge-target` queues. All participants must use the same machine, account, qlock implementation and state root. `qlock status` prints the authority: `<state-root>/qlock/resources.sqlite` (directory 0700, file 0600). An absolute `XDG_STATE_HOME` selects the root; otherwise it is `$HOME/.local/state`. Use local storage. Different roots are independent.

```sh
qlock hold simulator --slots 2 --owner alice --reason 'verify checkout' -w 60 --json
# Save the returned token as TOKEN. Keep it with this session, not just the checkout.
qlock check simulator --owner alice --token "$TOKEN" --json
qlock report simulator --owner alice --token "$TOKEN" --status 'running tests'
qlock status simulator --json
# After cleaning up the slot:
qlock release simulator --owner alice --token "$TOKEN"
```

- Names match `^[a-z0-9][a-z0-9._-]{0,63}$`. First admission declares `--slots N` (positive, default 1). Slots start at zero. Omit `--slots` to reuse capacity; change it only with no grants or waiters.
- `--owner` overrides `QLOCK_OWNER`. Choose a stable, distinct ID per agent; child agents may inherit the same environment. One owner can hold one session per name. A repeat `hold` is refused even if another slot is free. Owner and reason must be nonblank (maximum 128 and 500 characters); reported status is opaque text up to 1000 characters. Text output escapes controls.
- A session survives the invoking process and has **no automatic expiry**. `report` records status and time, not a heartbeat. `check` verifies the exact token and, when supplied, owner; inspect the returned phase before acting. Neither `status` nor `check` creates or advances named storage.
- `hold` defaults to immediate admission (`-w 0`); positive whole seconds wait in the same FIFO as `exec --resource`. A timeout abandons the request. A stopped poller loses its place within ten seconds. There are no named tickets or urgent lane.

### Run one foreground command

```sh
qlock exec --resource simulator --slots 2 -w 60 -- ./test-one-slot
```

The child receives `QLOCK_RESOURCE`, `QLOCK_SLOT` and `QLOCK_TOKEN`. Streams, literal arguments and exit status pass through. `-w` is required; `-1` waits forever and `-E` overrides the wait-timeout exit. Do not combine `--resource` with `--lock`, `--merge-target`, `--ticket` or `--urgent`. Command grants do not count against the one-session-per-owner limit. The default owner without `--owner` or `QLOCK_OWNER` is `exec:<pid>`. The command joined with spaces is the reason (500-character limit); do not put secrets in arguments or reports.

Keep work in the foreground. The grant ends when the direct child exits, not when its descendants exit. `release` cannot end a command grant. If qlock dies, a subsequent admission can reclaim the slot only after **both** recorded processes are gone. Status shows `runner` and `child` with PID, start time and `alive`; `null` means unknown. Missing or unverifiable identity (including a crash before recording the child) requires explicit takeover. Killing qlock is not a way to stop its child.

### Recover an observed slot

```sh
qlock status simulator --json
qlock take simulator --expect "$OBSERVED_TOKEN" --owner bob --reason 'recover abandoned device' --json
# Save the NEW token as NEW_TOKEN. Reconcile the actual resource before activating.
qlock check simulator --owner bob --token "$NEW_TOKEN" --json
qlock activate simulator --owner bob --token "$NEW_TOKEN" --json
```

`take` atomically replaces only the observed token, returning `previous` and a fresh session token in phase `recovering`. It can replace a command, a failed recovery or your own lost grant, but you cannot have another session on that name. **It does not stop or fence external work.** Serialize actual operations and recovery per slot. Under that exclusion, check your own token and owner before reading or changing external state, reconcile the old work, then `activate` to enter `held`. Repeating activation returns `changed: false`. You can `report` in either phase or `release` either session phase when clean. Never adopt a successor's token for delayed cleanup. A displaced runner notes the displacement on stderr and leaves its successor alone.

### Named metadata and errors

Use `--json` on named operations other than `exec` for one document and silent stderr. `status [NAME]` returns `{ok:true, kind:"resources", db, resources:[{name, slots, grants, waiters, takeovers}]}`. Omit the name for all pools. A missing database or unknown name gives an empty list. Waiters are in serving order; the most recent 20 takeovers per pool are newest first. Other successes include `kind` (command name), `name`, `slot`, `owner`, `token`, `lifetime`, `phase`, `cwd`, `reason`, `at` and any `status`/`statusAt`. Times are epoch milliseconds. Tokens are visible cooperative claim IDs, not authorization secrets.

Failures return `ok:false`, `kind:"error"`, `reason` and `message`. Exit 75 (`resource_full`, `timed_out`, `already_held`) and 3 (`stale_token`, `not_owner`) include current `holders`. Recently displaced tokens also get `displacedBy` with owner, reason, time (`at`) and successor token. Exit 2 means `usage` or `capacity_mismatch`; exit 1 means `queue_busy`, `unsupported_schema` or `execution_failed`. A newer schema is refused without modification.

## Execute or resume a ticketed command

`exec` owns the whole lifecycle: join the queue, wait for a turn, claim it atomically, and execute the child. `status` inspects the queue without creating a ticket; checking status first is not necessary and does not grant permission to execute.

```sh
qlock exec --lock /tmp/project-check.lock -w 180 -- bun run check
qlock status --lock /tmp/project-check.lock
qlock exec --lock /tmp/project-check.lock -w 180 --urgent "user blocked on verification" -- bun run check
```

Select a queue with `--lock PATH` or `--merge-target BRANCH`, not both. Put the complete child invocation after `--`; everything after it belongs to the child, including `--help`, `--json` and further `--` arguments. Child stdin, stdout, stderr and exit status pass through. Queue progress and errors go to stderr.

Without `--ticket`, `exec` creates a new ticket. A wait timeout retains its place and reports its ID in the diagnostic. Resume by supplying that ID, the same lock and the command again:

```sh
qlock exec --lock /tmp/project-check.lock -w 180 --ticket 42 -- bun run check
```

Ticket IDs belong to one resolved lock. If you change directories, use the same absolute lock path, or the same repository and merge target. Resuming never creates another ticket. A running ticket is refused, and a gone ticket returns exit 3 rather than silently rejoining. To deliberately start again, omit `--ticket`. `--urgent` applies only when joining and cannot be combined with `--ticket`; resuming preserves the ticket's priority.

`-w` is required and takes whole seconds. `-w 0` executes immediately if the ticket is ready; otherwise it returns with the ticket still queued. `-w -1` waits forever and is discouraged for agents. `-E CODE` changes the wait-timeout status to an integer from 1 to 255. A ready ticket expires after 30 seconds without execution, so resume promptly once its turn arrives.

| Exit | Meaning                                                                   |
| ---- | ------------------------------------------------------------------------- |
| 0    | Status succeeded, or child exited successfully                            |
| 1    | Execution or storage failure                                              |
| 2    | Invalid usage                                                             |
| 3    | Ticket gone; omit `--ticket` to join again                                |
| 75   | Wait timed out with the ticket retained, or the ticket is already running |

Execution otherwise returns the child's status. A child can itself return any of the listed codes; qlock's diagnostics distinguish queue failures. A timeout only bounds the wait for admission, not the child's runtime. No command is started later in the background after a timeout: resume with `exec` to run it.

## Ticketed queue metadata

`status --json` emits exactly one JSON document to stdout on success or failure, with silent stderr. Help is plain text. Put `--json` before other options so parsing failures also use JSON; a token consumed as an option value is not a flag:

```sh
qlock status --json --lock /tmp/project-check.lock
```

Success has `ok: true`, `kind: "status"`, the resolved `lock`, and the ordered `tickets` array. Tickets carry `id`, `cwd`, `urgent` (a reason or null), and `state`:

- `queued`: waiting for an unreserved turn.
- `ready`: `readyAt` gives the reservation time in epoch milliseconds.
- `running`: `pid` identifies qlock, `command` is the literal argument vector, and `startedAt` is in epoch milliseconds.

Errors have `ok: false`, `kind: "error"`, `reason` and `message`, plus known lock context. Before lock resolution, any parsed `lock`/`mergeTarget` options appear under `target`; a top-level `lock` is always resolved. Branch on `reason`, not message text. Native failures use `execution_failed` or the more specific `repository_lookup_failed` / `queue_busy`. Exit codes keep their meaning in JSON mode.

`exec` does not accept `--json`: arbitrary child streams cannot form one qlock JSON document. An `exec` wait-timeout diagnostic on stderr includes the retained ticket ID and queue position. Resume with `--ticket ID` before the `--` separator. A child's own `--json` remains untouched.

## Bundled instructions

Read version-matched guidance directly from the executable. Application commands, queue policy and merge authorization remain project-owned.

```sh
qlock skills --help
qlock skills
qlock skills get command-queues
```

These commands work offline outside a repository without Git, a tracker or configuration. The standalone build embeds all content; command help explains discovery and resource reads.

With `--json`, discovery returns `ok: true`, `kind: "skills_list"` and `skills`; reads return `ok: true`, `kind: "skills_get"`, `name`, `path` and `content`. Errors use the envelope described above and exit 2 for unknown names, resources or invalid usage. Text errors go to stderr.

## Serialize merges

```sh
qlock exec --merge-target main -w 180 -- git merge --ff-only feature/example
qlock exec --merge-target main -w 180 --ticket 42 -- git merge --ff-only feature/example
```

The second command illustrates resuming after a timeout; use the reported ticket ID, not a fixed value. Use the actual destination branch and any arguments the merge command requires. Use `--merge-target` instead of `--lock`. Run from a checkout of the destination repository. `git worktree list` supplies its canonical checkout path; that path and the full destination ref select one local queue. `main` and `refs/heads/main` share a queue; different repositories or destination branches do not.

The merge lock is `<state-root>/hive/qlock/agent-merge-<sha256>.lock`, hashing the canonical path and full ref, each followed by a newline. The state root is `XDG_STATE_HOME` only when it is an absolute path; unset, empty or relative values use `$HOME/.local/state`. All participants must use the same state root; different roots select independent queues. Explicit `--lock` paths are unchanged. `status` also accepts `--merge-target` instead of `--lock`.

## Ticketed queue storage and process lifetime

Each queue has one private SQLite database under `LOCK.d/queue.sqlite`. Short synchronous transactions serialize queue updates and execution claims; the database is not locked for the duration of a command. Competing state writers wait up to five seconds before reporting `queue_busy`, distinct from a ticket wait timeout. Corrupt state fails visibly instead of resetting the queue. Keep queues on a local filesystem: this is single-machine coordination, not a distributed lock. Do not move or remove an active queue's database or directory.

There is no daemon. Each invocation advances the queue, dropping expired ready tickets and dead runners. A timeout or waiting process exiting does not cancel a queued ticket. An urgent ticket does not pre-empt ready or running work. All participants must use the same qlock implementation; replacing it requires draining existing runners and queues first.

INT, TERM and HUP sent to qlock forward TERM to its immediate child; the slot is released after that child exits. Commands must remain in the foreground rather than detach their work. The owner is qlock's PID; this is not process-tree supervision. SIGKILL cannot be forwarded: killing qlock that way can leave its child running without the lock. Before stopping a runner, inspect `qlock status --lock PATH` and confirm its owner is no longer working.

## Verify

Tests require Bash and Git on `PATH` in addition to Bun.

```sh
bun run check
```

Pure/injected tests exercise queue policy and CLI contracts; integration tests use real temporary queues and child processes.

## License

MIT. Extracted from [Hive](https://github.com/codethread/hive); this repository builds and runs independently.

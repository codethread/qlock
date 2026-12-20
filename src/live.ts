import { Database, SQLiteError } from "bun:sqlite";
import type { Dependencies, LockTarget, QueueStore } from "./run.ts";
import { EXIT, QlockError, emptyQueue, parseQueue } from "./queue.ts";
import type { ResourceRequest, ResourceResult } from "./resources.ts";
// eslint-disable-next-line import/no-nodejs-modules -- Resolve caller-selected queue and database paths.
import { isAbsolute, join, resolve } from "node:path";
import type { QueueState } from "./queue.ts";
// eslint-disable-next-line import/no-nodejs-modules -- Resolve the default user state root at the live boundary.
import { homedir } from "node:os";
// eslint-disable-next-line import/no-nodejs-modules -- Queue directory creation is a native filesystem boundary.
import { mkdir } from "node:fs/promises";
import { runResource } from "./resources.ts";
import { waitForChild } from "./foreground.ts";
import { z } from "zod";

const BUSY_TIMEOUT_MS = 5000;
const PROBE_SIGNAL = 0;
const NONEMPTY = 1;
const rowSchema = z.strictObject({ snapshot: z.string() });

interface LockResolution {
	/** User home used when no state root is selected. */
	home: string;
	/** Raw XDG_STATE_HOME; only absolute paths override the home-based default. */
	stateHome: string | undefined;
	/** Native repository identity and ref-validation commands. */
	capture: typeof capture;
}

export function createLiveDependencies(): Dependencies & {
	runResource: (request: ResourceRequest) => Promise<ResourceResult>;
} {
	const root = stateRoot(homedir(), process.env.XDG_STATE_HOME);
	return {
		runResource: (request) => runResource(join(root, "qlock", "resources.sqlite"), request),
		resolveLock: (target) =>
			resolveLock(target, {
				home: homedir(),
				stateHome: process.env.XDG_STATE_HOME,
				capture,
			}),
		openQueue,
		now: Date.now,
		sleep: (milliseconds) => Bun.sleep(milliseconds),
		isAlive,
		execute: executeChild,
		pid: process.pid,
		cwd: process.cwd(),
		stdout: (text) => {
			process.stdout.write(text);
		},
		stderr: (text) => {
			process.stderr.write(text);
		},
	};
}

/** SQLite's write transaction serializes snapshots across processes and releases on process death. */
// eslint-disable-next-line max-statements -- Initialize and close the native connection within one ownership scope.
export async function openQueue(lock: string): Promise<QueueStore> {
	const directory = `${lock}.d`;
	await mkdir(directory, { recursive: true });
	const database = new Database(resolve(directory, "queue.sqlite"), { create: true });
	try {
		database.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		database.run(
			"CREATE TABLE IF NOT EXISTS queue (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL)",
		);
		const load = database.query("SELECT snapshot FROM queue WHERE id = 1");
		const save = database.query(
			"INSERT INTO queue (id, snapshot) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot",
		);
		const update = database.transaction((transform: (state: QueueState) => QueueState) => {
			const row = load.get();
			let state = emptyQueue();
			if (row !== null) {
				state = parseQueue(JSON.parse(rowSchema.parse(row).snapshot));
			}
			const next = transform(state);
			save.run(JSON.stringify(next));
			return next;
		});
		return {
			update: (transform) => {
				try {
					return update.immediate(transform);
				} catch (error) {
					return failQueue(error, lock);
				}
			},
			close: () => database.close(),
		};
	} catch (error) {
		database.close();
		return failQueue(error, lock);
	}
}

// Validate the destination and resolve repository identity in one command boundary.
// eslint-disable-next-line max-statements
export async function resolveLock(target: LockTarget, deps: LockResolution): Promise<string> {
	if (target.kind === "path") {
		return resolve(target.path);
	}
	const valid = await deps.capture(["git", "check-ref-format", target.ref]);
	if (valid.code !== EXIT.success) {
		throw new QlockError("usage", `Invalid merge target: ${target.ref}`, EXIT.usage);
	}
	const root = await deps.capture(["git", "worktree", "list", "--porcelain", "-z"]);
	if (root.code !== EXIT.success) {
		throw new QlockError(
			"repository_lookup_failed",
			`git worktree list failed: ${root.stderr.trim()}`,
		);
	}
	const prefix = "worktree ";
	const [first] = root.stdout.split("\0");
	const canonical = z
		.string()
		.startsWith(prefix)
		.min(prefix.length + NONEMPTY)
		.parse(first)
		.slice(prefix.length);
	const key = new Bun.CryptoHasher("sha256").update(`${canonical}\n${target.ref}\n`).digest("hex");
	return join(stateRoot(deps.home, deps.stateHome), "hive", "qlock", `agent-merge-${key}.lock`);
}

// --- Private functions ---

function stateRoot(home: string, stateHome: string | undefined): string {
	if (!stateHome || !isAbsolute(stateHome)) {
		return join(home, ".local", "state");
	}
	return stateHome;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, PROBE_SIGNAL);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") {
			return false;
		}
		throw error;
	}
}

function executeChild(command: string[]): Promise<number> {
	return waitForChild(
		Bun.spawn(command, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }),
	);
}

async function capture(argv: string[]) {
	const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr };
}

function failQueue(error: unknown, lock: string): never {
	if (error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY")) {
		throw new QlockError(
			"queue_busy",
			"Queue storage stayed busy beyond the five-second transaction timeout",
			EXIT.failure,
			{ lock },
		);
	}
	throw error;
}

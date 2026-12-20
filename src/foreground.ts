/* eslint-disable unicorn/no-null -- Null is explicit unknown process evidence in storage and status. */
import type { Grant, ProcessIdentity } from "./resource-store.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const PROBE_SIGNAL = 0;
const SUCCESS = 0;

export async function waitForChild(child: Bun.Subprocess): Promise<number> {
	const forward = () => child.kill("SIGTERM");
	for (const signal of SIGNALS) {
		process.on(signal, forward);
	}
	try {
		return await child.exited;
	} finally {
		for (const signal of SIGNALS) {
			process.off(signal, forward);
		}
	}
}

export function identify(pid: number): ProcessIdentity {
	return { pid, startedAt: probe(pid)?.startedAt ?? null };
}

/** Enrich only the read snapshot; never persist a liveness verdict. */
export function observe(grant: Grant): void {
	if (grant.lifetime === "command") {
		grant.runner.alive = alive(grant.runner);
		if (grant.child) {
			grant.child.alive = alive(grant.child);
		}
	}
}

export function abandoned(grant: Grant): boolean {
	return (
		grant.lifetime === "command" &&
		grant.child !== null &&
		alive(grant.runner) === false &&
		alive(grant.child) === false
	);
}

// --- Private functions ---

function alive(identity: ProcessIdentity): boolean | null {
	if (identity.startedAt === null) {
		return null;
	}
	const current = probe(identity.pid);
	if (current) {
		return !current.zombie && current.startedAt === identity.startedAt;
	}
	// No ps result can also mean insufficient permissions. Only ESRCH proves absence.
	try {
		process.kill(identity.pid, PROBE_SIGNAL);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") {
			return false;
		}
	}
	return null;
}

/** MacOS and Linux ps provide lstart in whole seconds. An ambiguous same-second PID stays held. */
function probe(pid: number) {
	try {
		// eslint-disable-next-line node/no-sync -- Synchronous snapshot outside every SQLite transaction.
		const result = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "stat=", "-o", "lstart="], {
			env: { TZ: "UTC", LC_ALL: "C" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		if (result.exitCode !== SUCCESS) {
			return null;
		}
		return parseProcess(result.stdout.toString().trim());
	} catch {
		// Unavailable process inspection is not evidence that a process exited.
		return null;
	}
}

function parseProcess(output: string) {
	const match = /^(?<state>\S+)\s+(?<time>.+)$/u.exec(output);
	if (!match?.groups) {
		return null;
	}
	const startedAt = Date.parse(`${match.groups.time} UTC`);
	if (Number.isFinite(startedAt)) {
		return { startedAt, zombie: match.groups.state?.startsWith("Z") };
	}
	return null;
}

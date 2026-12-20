/* eslint-disable max-statements -- Observe the complete grant lifecycle through the executable. */
/* eslint-disable no-magic-numbers -- The public API fixes exit codes, limits and slot numbers. */
/* eslint-disable import/no-nodejs-modules -- Compiled executable and private filesystem fixtures. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";

let root = "";
let binary = "";
let directory = "";
let db = "";

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "qlock-resources-"));
	binary = join(root, "qlock");
	const build = Bun.spawn([
		process.execPath,
		"build",
		join(import.meta.dirname, "../../bin/qlock.ts"),
		"--compile",
		"--outfile",
		binary,
	]);
	expect(await build.exited).toBe(0);
});
afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
	directory = await mkdtemp(join(root, "case-"));
	db = join(directory, "qlock", "resources.sqlite");
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

test("status and check never create storage; a pool can be resized only when idle", async () => {
	expect(await json(["status"])).toEqual({ ok: true, kind: "resources", db, resources: [] });
	expect(await json(["check", "sim", "--token", "lost"], 3)).toMatchObject({
		reason: "stale_token",
		holders: [],
	});
	expect(await Bun.file(db).exists()).toBe(false);
	const one = await hold("a", ["--slots", "2"]);
	expect(one).toMatchObject({
		kind: "hold",
		name: "sim",
		slot: 0,
		owner: "a",
		phase: "held",
		lifetime: "session",
	});
	const dirInfo = await stat(join(directory, "qlock"));
	const fileInfo = await stat(db);
	expect(dirInfo.mode & 0o777).toBe(0o700);
	expect(fileInfo.mode & 0o777).toBe(0o600);
	expect(await hold("a", [], 75)).toMatchObject({
		reason: "already_held",
		holders: [{ token: one.token }],
	});
	expect(await hold("b", ["--slots", "1"], 2)).toMatchObject({ reason: "capacity_mismatch" });
	const two = await hold("b");
	expect(two.slot).toBe(1);
	expect(await hold("c", [], 75)).toMatchObject({
		reason: "resource_full",
		holders: [{ owner: "a" }, { owner: "b" }],
	});
	await release(one.token, "a");
	await release(two.token, "b");
	await hold("c", ["--slots", "3"]);
	const { resources } = await json(["status", "sim"]);
	expect(resources).toMatchObject([{ name: "sim", slots: 3, waiters: [], takeovers: [] }]);
});

test("exact tokens fence recovery, including a failed recovery by the same owner", async () => {
	const { token } = await hold("a");
	const claim = ["sim", "--token", token];
	expect(await json(["release", ...claim, "--owner", "b"], 3)).toMatchObject({
		reason: "not_owner",
		holders: [{ token }],
	});
	await json(["report", ...claim, "--owner", "a", "--status", "testing"]);
	const next = await take(token, "b");
	expect(next).toMatchObject({
		phase: "recovering",
		previous: { token, status: "testing", statusAt: expect.any(Number) },
	});
	const last = await take(next.token, "b");
	expect(last.token).not.toBe(next.token);
	expect(await release(token, "a", 3)).toMatchObject({
		reason: "stale_token",
		holders: [{ token: last.token }],
		displacedBy: { owner: "b", reason: "reset", token: next.token, at: expect.any(Number) },
	});
	const activate = ["activate", "sim", "--token", last.token, "--owner", "b"];
	expect(await json(activate)).toMatchObject({ phase: "held", changed: true });
	expect(await json(activate)).toMatchObject({ changed: false });
	expect(await json(["check", "sim", "--token", last.token])).toMatchObject({
		owner: "b",
		slot: 0,
		phase: "held",
	});
});

test("concurrent replacements of one observed token have exactly one winner", async () => {
	const { token } = await hold("a", ["--slots", "2"]);
	await hold("b");
	expect(await take(token, "b", 75)).toMatchObject({ reason: "already_held" });
	const attempts = await Promise.all(
		["c", "d", "e"].map((owner) =>
			run(["take", "sim", "--expect", token, "--owner", owner, "--reason", "reset", "--json"]),
		),
	);
	expect(attempts.map((result) => result.code).toSorted()).toEqual([0, 3, 3]);
	const { resources } = await json(["status"]);
	expect(resources[0].takeovers).toHaveLength(1);
	expect(resources[0].grants).toHaveLength(2);
	for (const attempt of attempts.filter((result) => result.code === 3)) {
		expect(JSON.parse(attempt.stdout)).toMatchObject({
			reason: "stale_token",
			holders: resources[0].grants,
		});
	}
});

test("a future schema refuses both reads and writes without modifying the database", async () => {
	await hold("a");
	const database = new Database(db);
	database.run("PRAGMA user_version = 999");
	database.close();
	const before = await Bun.file(db).bytes();
	expect(await json(["status"], 1)).toMatchObject({ reason: "unsupported_schema" });
	expect(await hold("b", [], 1)).toMatchObject({ reason: "unsupported_schema" });
	expect(await Bun.file(db).bytes()).toEqual(before);
});

test("a stopped waiter cannot be bypassed until its polling lease expires", async () => {
	const { token } = await hold("a");
	const stopped = start(["hold", "sim", "--owner", "b", "--reason", "pause", "-w", "30", "--json"]);
	try {
		await waitUntil(async () => {
			const { resources } = await json(["status"]);
			return resources[0].waiters[0]?.owner === "b";
		});
		stopped.kill("SIGSTOP");
		await release(token, "a");
		expect(await hold("late", [], 75)).toMatchObject({ reason: "resource_full", holders: [] });
		expect(await hold("late", ["--slots", "2"], 2)).toMatchObject({ reason: "capacity_mismatch" });
	} finally {
		stopped.kill("SIGKILL");
		await stopped.exited;
	}
	expect(await hold("late", ["-w", "10"])).toMatchObject({ owner: "late", slot: 0 });
}, 15_000);

test("timeout abandons the waiter; a duplicate session never joins", async () => {
	await hold("a");
	expect(await hold("a", ["-w", "30"], 75)).toMatchObject({ reason: "already_held" });
	expect(await hold("b", ["-w", "1"], 75)).toMatchObject({
		reason: "timed_out",
		holders: [{ owner: "a" }],
	});
	const { resources } = await json(["status"]);
	expect(resources[0].waiters).toEqual([]);
	expect(await hold("b", ["-w", "-1"], 2)).toMatchObject({ reason: "usage" });
});

const command = ["exec", "--resource", "sim", "-w", "0"];
const foreground = [
	"--",
	"/bin/sh",
	"-c",
	String.raw`printf "%s %s %s\n" "$QLOCK_RESOURCE" "$QLOCK_SLOT" "$QLOCK_TOKEN"; read -r line; exit 19`,
];

test("command and session grants share slots, not owner limits, streams or cleanup", async () => {
	await hold("a", ["--slots", "2"]);
	const runner = start([...command, "--owner", "a", ...foreground]);
	try {
		const grant = await running(runner.pid);
		expect(grant).toMatchObject({
			slot: 1,
			lifetime: "command",
			owner: "a",
			runner: { pid: runner.pid, alive: true },
			child: { alive: true },
		});
		expect(await release(grant.token, "a", 2)).toMatchObject({ reason: "usage" });
		expect(await hold("b", [], 75)).toMatchObject({ reason: "resource_full" });
		const takeover = await take(grant.token, "b");
		expect(takeover).toMatchObject({
			slot: 1,
			phase: "recovering",
			previous: { lifetime: "command" },
		});
		runner.stdin.end();
		expect(await runner.exited).toBe(19);
		expect(await new Response(runner.stdout).text()).toBe(`sim 1 ${grant.token}\n`);
		expect(await new Response(runner.stderr).text()).toContain("displaced");
		expect(await json(["check", "sim", "--token", takeover.token])).toMatchObject({
			owner: "b",
			phase: "recovering",
		});
	} finally {
		runner.stdin.end();
		await runner.exited;
	}
});

test("runner death cannot free a live direct child's slot; only a mutation reaps both gone", async () => {
	// Bun closes a subprocess's stdin pipe on runner death. Gate the orphan independently.
	const runner = start([
		...command,
		"--",
		"/bin/sh",
		"-c",
		"n=0; while [ ! -f done ] && [ $n -lt 200 ]; do n=$((n+1)); sleep 0.05; done",
	]);
	try {
		const grant = await running(runner.pid);
		expect(grant.owner).toBe(`exec:${runner.pid}`);
		runner.kill("SIGKILL");
		await runner.exited;
		expect(await hold("b", [], 75)).toMatchObject({
			reason: "resource_full",
			holders: [{ token: grant.token }],
		});
		const { resources } = await json(["status"]);
		expect(resources[0].grants).toMatchObject([
			{ runner: { alive: false }, child: { alive: true } },
		]);
	} finally {
		await Bun.write(join(directory, "done"), "done");
		runner.stdin.end();
		await runner.exited;
	}
	await waitUntil(async () => {
		const { resources } = await json(["status"]);
		return resources[0].grants[0].child.alive === false;
	});
	expect(await hold("b")).toMatchObject({ slot: 0 });
});

test("a waiting command precedes a later hold; a timed-out command drops out", async () => {
	const { token } = await hold("a");
	expect(
		await run(["exec", "--resource", "sim", "-w", "1", "-E", "91", "--", "true"]),
	).toMatchObject({ code: 91, stdout: "" });
	const runner = start(["exec", "--resource", "sim", "--owner", "b", "-w", "-1", ...foreground]);
	try {
		await waitUntil(async () => {
			const { resources } = await json(["status"]);
			return resources[0].waiters[0]?.owner === "b";
		});
		const later = hold("c", ["-w", "5"]);
		await waitUntil(async () => {
			const { resources } = await json(["status"]);
			return resources[0].waiters[1]?.owner === "c";
		});
		await release(token, "a");
		expect(await running(runner.pid)).toMatchObject({ owner: "b", slot: 0 });
		runner.stdin.end();
		expect(await runner.exited).toBe(19);
		expect(await later).toMatchObject({ owner: "c", slot: 0 });
	} finally {
		runner.stdin.end();
		await runner.exited;
	}
}, 10_000);

test("resource exec keeps literal arguments, streams and exit; spawn failure frees its slot", async () => {
	expect(await run([...command, "--", join(directory, "missing")])).toMatchObject({
		code: 1,
		stdout: "",
	});
	expect(
		await run([
			...command,
			"--",
			"/bin/sh",
			"-c",
			'printf "%s|%s|%s|%s" "$@"; printf problem >&2; exit 19',
			"child",
			"--",
			"--json",
			"--help",
			"two words",
		]),
	).toEqual({ code: 19, stdout: "--|--json|--help|two words", stderr: "problem" });
	expect(await hold("a")).toMatchObject({ slot: 0 });
});

test("storage contention and corrupt databases have distinct failure reasons", async () => {
	await hold("a");
	const writer = new Database(db);
	try {
		writer.run("BEGIN IMMEDIATE");
		expect(await hold("b", [], 1)).toMatchObject({ reason: "queue_busy" });
	} finally {
		writer.close();
	}
	await Bun.write(db, "broken");
	expect(await json(["status"], 1)).toMatchObject({ reason: "execution_failed" });
	expect(await Bun.file(db).text()).toBe("broken");
}, 20_000);

test("check and status preserve bytes, and only text output escapes terminal controls", async () => {
	const owner = "a\u001B[0m";
	const { token } = await json(["hold", "sim", "--reason", "test\rline"], 0, owner);
	const claim = ["sim", "--token", token];
	const status = "busy\n\u001B]0;title\u0007\u009B";
	expect(await json(["report", ...claim, "--status", status], 0, owner)).toMatchObject({
		owner,
		status,
	});
	const before = await Bun.file(db).bytes();
	expect(await json(["check", ...claim])).toMatchObject({ status, owner });
	expect(await json(["check", ...claim, "--owner", "b"], 3, owner)).toMatchObject({
		reason: "not_owner",
	});
	expect(await json(["status", "another"])).toMatchObject({ resources: [] });
	const text = await run(["status"]);
	expect(text.stdout).toContain(db);
	expect(text.stdout).toContain(String.raw`busy\u000a\u001b`);
	expect(text.stdout).not.toContain("\u001B");
	expect(text.stdout).not.toContain("\r");
	expect(text.stdout).not.toContain("\u009B");
	expect(await Bun.file(db).bytes()).toEqual(before);
});

test("takeover evidence retains exactly twenty replacements, not owner-only authority", async () => {
	const original = await hold("a");
	let grant = original;
	for (let index = 0; index < 21; index += 1) {
		// eslint-disable-next-line no-await-in-loop -- Each replacement consumes the previous grant.
		grant = await take(grant.token, "a");
	}
	const { resources } = await json(["status"]);
	expect(resources[0].takeovers).toHaveLength(20);
	expect(resources[0].takeovers[0].displacedBy.token).toBe(grant.token);
	expect(await release(original.token, "a", 3)).not.toHaveProperty("displacedBy");
	const claim = ["sim", "--owner", "a", "--token", grant.token];
	expect(await json(["report", ...claim, "--status", "resetting"])).toMatchObject({
		phase: "recovering",
	});
	await release(grant.token, "a");
	expect(await hold("a")).toMatchObject({ phase: "held", slot: 0 });
});

test.each(
	[
		["hold", "UPPER", "--owner", "a", "--reason", "test"],
		["hold", "sim", "--reason", "test"],
		["hold", "sim", "--owner", "a", "--reason", " "],
		["hold", "sim", "--owner", " ", "--reason", "test"],
		["hold", "sim", "--owner", "a".repeat(129), "--reason", "test"],
		["hold", "sim", "--owner", "a", "--reason", "x".repeat(501)],
		["report", "sim", "--owner", "a", "--token", "lost", "--status", "x".repeat(1001)],
		["hold", "sim", "--owner", "a", "--reason", "test", "--slots", "0"],
		["hold", "sim", "--owner", "a", "--reason", "test", "-w", "1.5"],
		["status", "sim", "--lock", "lock"],
		["status", "sim", "--merge-target", "main"],
	].map((args) => ({ args })),
)("invalid named inputs fail before IO %#", async ({ args }) => {
	expect(await json(args, 2)).toMatchObject({ reason: "usage" });
	expect(await Bun.file(db).exists()).toBe(false);
});

test.each([
	["--lock", "lock"],
	["--merge-target", "main"],
	["--urgent", "test"],
	["--ticket", "1"],
])("resource exec conflicts with %s", async (flag, value) => {
	expect(await run([...command, flag, value, "--", "true"])).toMatchObject({ code: 2, stdout: "" });
	expect(await Bun.file(db).exists()).toBe(false);
});

// --- Private functions ---

function hold(owner: string, flags: string[] = [], code = 0) {
	return json(["hold", "sim", "--owner", owner, "--reason", "test", ...flags], code);
}

function release(token: string, owner: string, code = 0) {
	return json(["release", "sim", "--token", token, "--owner", owner], code);
}

function take(token: string, owner: string, code = 0) {
	return json(["take", "sim", "--expect", token, "--owner", owner, "--reason", "reset"], code);
}

async function json(args: string[], code = 0, owner?: string) {
	const result = await run([...args, "--json"], owner);
	expect(result.stderr).toBe("");
	expect(result.code).toBe(code);
	const body = JSON.parse(result.stdout);
	expect(body.ok).toBe(code === 0);
	return body;
}

function start(args: string[], owner?: string) {
	return Bun.spawn([binary, ...args], {
		cwd: directory,
		env: { ...process.env, XDG_STATE_HOME: directory, QLOCK_OWNER: owner },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
}

async function run(args: string[], owner?: string) {
	const child = start(args, owner);
	child.stdin.end();
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr };
}

async function waitUntil(check: () => Promise<boolean>) {
	const deadline = Date.now() + 3000;
	// eslint-disable-next-line no-await-in-loop -- Observe the real subprocess, one snapshot at a time.
	while (!(await check())) {
		if (Date.now() >= deadline) {
			throw new Error("Timed out waiting for resource state");
		}
		// eslint-disable-next-line no-await-in-loop -- Yield until the next observation.
		await Bun.sleep(30);
	}
}

async function running(pid: number) {
	await waitUntil(async () => {
		const { resources } = await json(["status"]);
		return resources[0]?.grants.some(
			(grant: { runner?: { pid: number }; child?: { alive: boolean } }) =>
				grant.runner?.pid === pid && grant.child?.alive,
		);
	});
	const { resources } = await json(["status"]);
	return resources[0].grants.find(
		(grant: { runner?: { pid: number } }) => grant.runner?.pid === pid,
	);
}

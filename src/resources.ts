import { EXIT, QlockError } from "./queue.ts";
import type { Grant, ProcessIdentity, Resource, Waiter } from "./resource-store.ts";
import {
	abandon,
	declare,
	grants,
	heartbeat,
	insertGrant,
	openResources,
	prune,
	recordChild,
	recordTakeover,
	removeGrant,
	resources,
	storageError,
} from "./resource-store.ts";
import { abandoned, identify, observe, waitForChild } from "./foreground.ts";
import type { Database } from "bun:sqlite";

const FIRST_SLOT = 0;
const EMPTY = 0;
const DEFAULT_SLOTS = 1;
const NEXT_SLOT = 1;
const POLL_MS = 200;
const LEASE_MS = 6000;
const SECOND_MS = 1000;
const IMMEDIATE = 0;
const FOREVER = -1;

interface Identity {
	/** Pool key, independent of the working directory. */
	name: string;
	/** Cooperative owner ID. */
	owner: string;
}
interface Claim extends Identity {
	/** Exact observed grant ID. */
	token: string;
}
interface Admission extends Identity {
	/** Caller-supplied purpose. */
	reason: string;
	/** Explicit declaration or reuse of the current capacity. */
	slots: number | undefined;
	/** Whole seconds before abandoning the request. */
	wait: number;
}
interface Execution extends Admission {
	/** Child arguments are not reparsed. */
	command: string[];
	/** Requested exit status on immediate refusal or timeout. */
	timeoutCode: number;
	/** Shared command slot rather than a durable session. */
	kind: "exec";
}
type Join = ({ kind: "hold" } & Admission) | Execution;
export type ResourceRequest =
	| { kind: "resources"; name: string | undefined }
	| Join
	| ({ kind: "take"; reason: string } & Claim)
	| { kind: "check"; name: string; owner: string | undefined; token: string }
	| ({ kind: "release" | "activate" } & Claim)
	| ({ kind: "report"; status: string } & Claim);

export type ResourceResult =
	| { kind: "executed"; code: number }
	| { kind: "resources"; db: string; resources: Resource[] }
	| ({ kind: "check" | "release" | "report" | "hold" } & Grant)
	| ({ kind: "activate"; changed: boolean } & Grant)
	| ({ kind: "take"; previous: Grant } & Grant);

// eslint-disable-next-line max-statements -- Keep connection ownership in one place.
export async function runResource(path: string, request: ResourceRequest): Promise<ResourceResult> {
	try {
		if (request.kind === "resources" || request.kind === "check") {
			using reader = openResources(path, true);
			const listing = reader?.transaction(() => resources(reader, request.name))() ?? [];
			if (request.kind === "resources") {
				for (const pool of listing) {
					pool.grants.forEach(observe);
				}
				return { kind: "resources", db: path, resources: listing };
			}
			return { kind: "check", ...current(listing.at(FIRST_SLOT), request) };
		}
		using writer = openResources(path, false);
		if (request.kind === "hold" || request.kind === "exec") {
			const grant = await acquire(writer, request);
			if (request.kind === "exec") {
				return { kind: "executed", code: await execute(writer, grant, request.command) };
			}
			return { kind: "hold", ...grant };
		}
		return writer
			.transaction(() => {
				const [pool] = resources(writer, request.name);
				return change(writer, request, pool);
			})
			.immediate();
	} catch (error) {
		return storageError(error);
	}
}

// --- Private functions ---

function current(
	pool: Resource | undefined,
	request: { token: string; owner: string | undefined },
): Grant {
	const holders = pool?.grants ?? [];
	const grant = holders.find((entry) => entry.token === request.token);
	if (!grant) {
		const event = pool?.takeovers.find((entry) => entry.previous.token === request.token);
		throw new QlockError("stale_token", "Token is no longer current on this resource", EXIT.gone, {
			holders,
			displacedBy: event?.displacedBy,
		});
	}
	if (request.owner !== undefined && request.owner !== grant.owner) {
		throw new QlockError("not_owner", "Current grant belongs to another owner", EXIT.gone, {
			holders,
		});
	}
	return grant;
}

function duplicateSession(
	holders: Grant[],
	owner: string,
	except?: string,
): QlockError | undefined {
	if (
		holders.some(
			(grant) => grant.lifetime === "session" && grant.owner === owner && grant.token !== except,
		)
	) {
		return new QlockError(
			"already_held",
			"Owner already holds this resource; check for a shared QLOCK_OWNER",
			EXIT.queued,
			{ holders },
		);
	}
	return undefined;
}

function session(
	request: Identity & { reason: string },
	slot: number,
	phase: Grant["phase"],
): Grant {
	return {
		name: request.name,
		owner: request.owner,
		reason: request.reason,
		cwd: process.cwd(),
		slot,
		phase,
		token: crypto.randomUUID(),
		lifetime: "session",
		at: Date.now(),
	};
}

// eslint-disable-next-line max-statements -- One polling lease spans the complete wait.
async function acquire(db: Database, request: Join): Promise<Grant> {
	const execution = executionDetails(request);
	const waiter: Waiter = {
		id: crypto.randomUUID(),
		at: Date.now(),
		cwd: process.cwd(),
		owner: request.owner,
		reason: request.reason,
		lifetime: execution.lifetime,
	};
	let deadline = Number.POSITIVE_INFINITY;
	if (request.wait !== FOREVER) {
		deadline = waiter.at + request.wait * SECOND_MS;
	}
	const poll = db.transaction((dead: Grant[]) => {
		for (const grant of dead) {
			removeGrant(db, grant);
		}
		return admit(db, request, { waiter, deadline, runner: execution.runner });
	});
	while (true) {
		// Process inspection can block; recheck each exact claim inside the write transaction.
		const dead = grants(db, request.name).filter((grant) => abandoned(grant));
		const result = poll.immediate(dead);
		if (result instanceof QlockError) {
			throw result;
		}
		if (result) {
			return result;
		}
		const remaining = Math.max(IMMEDIATE, deadline - Date.now());
		// eslint-disable-next-line no-await-in-loop -- Never sleep inside the admission transaction.
		await Bun.sleep(Math.min(POLL_MS, remaining));
	}
}

function executionDetails(request: Join) {
	if (request.kind === "exec") {
		return { lifetime: "command", runner: identify(process.pid) } as const;
	}
	return { lifetime: "session", runner: undefined } as const;
}

function capacity(db: Database, request: Admission, pool: Resource | undefined): number {
	const slots = request.slots ?? pool?.slots ?? DEFAULT_SLOTS;
	if (pool?.slots !== slots) {
		if (pool && (pool.grants.length > EMPTY || pool.waiters.length > EMPTY)) {
			throw new QlockError(
				"capacity_mismatch",
				`Resource in use with ${pool.slots} slots`,
				EXIT.usage,
			);
		}
		declare(db, request.name, slots);
	}
	return slots;
}

// eslint-disable-next-line max-statements -- Commit waiter removal even when a timeout or refusal ends polling.
function admit(
	db: Database,
	request: Join,
	turn: { waiter: Waiter; deadline: number; runner: ProcessIdentity | undefined },
): Grant | QlockError | undefined {
	const { waiter, deadline, runner } = turn;
	let timeoutCode: number = EXIT.queued;
	if (request.kind === "exec") {
		({ timeoutCode } = request);
	}
	const now = Date.now();
	prune(db, now);
	const [pool] = resources(db, request.name, now);
	const holders = pool?.grants ?? [];
	if (request.wait !== IMMEDIATE && now >= deadline) {
		abandon(db, waiter.id);
		return new QlockError("timed_out", "Wait expired; request abandoned", timeoutCode, { holders });
	}
	const slots = capacity(db, request, pool);
	const duplicate = request.kind === "hold" && duplicateSession(holders, request.owner);
	if (duplicate) {
		abandon(db, waiter.id);
		return duplicate;
	}
	const [first] = pool?.waiters ?? [];
	if (holders.length >= slots || (first && first.id !== waiter.id)) {
		if (request.wait === IMMEDIATE) {
			return new QlockError(
				"resource_full",
				"No slot available for immediate admission",
				timeoutCode,
				{ holders },
			);
		}
		heartbeat(db, request.name, { waiter, expires: Math.min(now + LEASE_MS, deadline) });
		return undefined;
	}
	abandon(db, waiter.id);
	// Grants are ordered by slot; the first gap is the lowest free index.
	let slot = FIRST_SLOT;
	for (const grant of holders) {
		if (grant.slot !== slot) {
			break;
		}
		slot += NEXT_SLOT;
	}
	let grant = session(request, slot, "held");
	if (runner) {
		// eslint-disable-next-line unicorn/no-null -- Unknown child identity prevents crash reclamation until recorded.
		grant = { ...grant, phase: "held", lifetime: "command", runner, child: null };
	}
	insertGrant(db, grant);
	return grant;
}

// eslint-disable-next-line max-statements -- One exact-token comparison and replacement per mutation.
function change(
	db: Database,
	request: Exclude<ResourceRequest, { kind: "resources" | "check" | "hold" | "exec" }>,
	pool: Resource | undefined,
): ResourceResult {
	if (request.kind === "take") {
		const previous = current(pool, { token: request.token, owner: undefined });
		const duplicate = duplicateSession(pool!.grants, request.owner, previous.token);
		if (duplicate) {
			throw duplicate;
		}
		const grant = session(request, previous.slot, "recovering");
		const { owner, reason, at, token } = grant;
		recordTakeover(db, { previous, displacedBy: { owner, reason, at, token } });
		removeGrant(db, previous);
		insertGrant(db, grant);
		return { kind: "take", previous, ...grant };
	}
	const previous = current(pool, request);
	if (previous.lifetime === "command" && request.kind === "release") {
		throw new QlockError(
			"usage",
			"Command grants end with the child; use take for recovery",
			EXIT.usage,
		);
	}
	removeGrant(db, previous);
	if (request.kind === "release") {
		return { kind: "release", ...previous };
	}
	if (request.kind === "report") {
		const grant = { ...previous, status: request.status, statusAt: Date.now() };
		insertGrant(db, grant);
		return { kind: "report", ...grant };
	}
	const grant = { ...previous, phase: "held" as const };
	insertGrant(db, grant);
	return { kind: "activate", changed: previous.phase !== grant.phase, ...grant };
}

/** The grant is durable before spawn. Unknown child evidence always fails closed on a crash. */
// eslint-disable-next-line max-statements -- Keep spawn, signal handling and exact-token cleanup in one lifecycle.
async function execute(db: Database, grant: Grant, command: string[]): Promise<number> {
	let exited: Promise<number> = Promise.resolve(EXIT.failure);
	let code: number = EXIT.failure;
	try {
		const pid = db
			.transaction(() => {
				const [pool] = resources(db, grant.name);
				current(pool, grant);
				const child = Bun.spawn(command, {
					stdin: "inherit",
					stdout: "inherit",
					stderr: "inherit",
					env: {
						...process.env,
						QLOCK_RESOURCE: grant.name,
						QLOCK_SLOT: String(grant.slot),
						QLOCK_TOKEN: grant.token,
					},
				});
				exited = waitForChild(child);
				return child.pid;
			})
			.immediate();
		const child = identify(pid);
		db.transaction(() => recordChild(db, grant, child)).immediate();
	} finally {
		code = await exited;
		const released = db.transaction(() => removeGrant(db, grant)).immediate();
		if (!released) {
			process.stderr.write(
				`qlock: command grant ${grant.token} displaced; successor left untouched\n`,
			);
		}
	}
	return code;
}

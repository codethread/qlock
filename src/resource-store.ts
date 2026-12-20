/* eslint-disable node/no-sync -- SQLite setup and permissions share a synchronous transaction. */
import { Database, SQLiteError } from "bun:sqlite";
import { EXIT, QlockError } from "./queue.ts";
// eslint-disable-next-line import/no-nodejs-modules -- Create SQLite storage with user-only permissions.
import { chmodSync, closeSync, mkdirSync, openSync, statSync } from "node:fs";
// eslint-disable-next-line import/no-nodejs-modules -- Derive the private directory from the database path.
import { dirname } from "node:path";
import { z } from "zod";

const SCHEMA_VERSION = 1;
const ONE_ROW = 1;
const UNINITIALIZED = 0;
const DIRECTORY_MODE = 0o700;
const DATABASE_MODE = 0o600;
const BUSY_TIMEOUT_MS = 5000;
const HISTORY_LIMIT = 20;
const timestamp = z.int().nonnegative();
const processSchema = z.strictObject({
	pid: z.int().positive(),
	startedAt: timestamp.nullable(),
	alive: z.boolean().nullable().optional(),
});
const identitySchema = z.strictObject({
	name: z.string(),
	slot: z.int().nonnegative(),
	token: z.uuid(),
	owner: z.string(),
	cwd: z.string(),
	reason: z.string(),
	at: timestamp,
	status: z.string().optional(),
	statusAt: timestamp.optional(),
});
const grantSchema = z.discriminatedUnion("lifetime", [
	identitySchema.extend({ phase: z.enum(["held", "recovering"]), lifetime: z.literal("session") }),
	identitySchema.extend({
		phase: z.literal("held"),
		lifetime: z.literal("command"),
		runner: processSchema,
		child: processSchema.nullable(),
	}),
]);
const waiterSchema = z.strictObject({
	id: z.uuid(),
	owner: z.string(),
	reason: z.string(),
	cwd: z.string(),
	at: timestamp,
	lifetime: z.enum(["session", "command"]),
});
const takeoverSchema = z.strictObject({
	previous: grantSchema,
	displacedBy: identitySchema.pick({ owner: true, reason: true, token: true, at: true }),
});
const capacitySchema = z.strictObject({ name: z.string(), slots: z.int().positive() });
const versionSchema = z.strictObject({ user_version: z.int() });
const documentSchema = z.strictObject({ document: z.string() });

export type ProcessIdentity = z.infer<typeof processSchema>;
export type Waiter = z.infer<typeof waiterSchema>;
export type Grant = z.infer<typeof grantSchema>;
export type Takeover = z.infer<typeof takeoverSchema>;
export interface Resource {
	/** Machine-local pool key. */
	name: string;
	/** Declared capacity, including currently occupied slots. */
	slots: number;
	/** Current claims, ordered by slot. */
	grants: Grant[];
	/** Live requests, oldest first. */
	waiters: Waiter[];
	/** Recent replacements, newest first. */
	takeovers: Takeover[];
}

/** Never create a database for inspection, even on the first call. */
export function openResources(path: string, readOnly: false): Database;
export function openResources(path: string, readOnly: true): Database | undefined;
// eslint-disable-next-line max-statements -- The connection must close on every initialization failure.
export function openResources(path: string, readOnly: boolean): Database | undefined {
	if (readOnly) {
		if (!statSync(path, { throwIfNoEntry: false })) {
			return undefined;
		}
	} else {
		mkdirSync(dirname(path), { recursive: true, mode: DIRECTORY_MODE });
		closeSync(openSync(path, "a", DATABASE_MODE));
	}
	const db = new Database(path, { readonly: readOnly });
	try {
		db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		if (!readOnly) {
			db.transaction(() => {
				if (version(db) === UNINITIALIZED) {
					chmodSync(dirname(path), DIRECTORY_MODE);
					chmodSync(path, DATABASE_MODE);
					initialize(db);
				}
			}).immediate();
		}
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

export function storageError(error: unknown): never {
	if (error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY")) {
		throw new QlockError(
			"queue_busy",
			"Resource storage stayed busy beyond the five-second transaction timeout",
		);
	}
	throw error;
}

/** Read within one snapshot. Missing and not-yet-initialized stores have no pools. */
export function resources(db: Database, name: string | undefined, now = Date.now()): Resource[] {
	if (version(db) === UNINITIALIZED) {
		return [];
	}
	const rows = db
		.query("SELECT name, slots FROM pools WHERE ?1 IS NULL OR name = ?1 ORDER BY name")
		// eslint-disable-next-line unicorn/no-null -- SQL NULL means list all pools.
		.all(name ?? null);
	return rows.map((row) => {
		const pool = capacitySchema.parse(row);
		const waiters = db
			.query(`
			SELECT document FROM waiters
			WHERE name = ? AND expires > ?
			ORDER BY position
		`)
			.all(pool.name, now);
		const history = db
			.query("SELECT document FROM takeovers WHERE name = ? ORDER BY id DESC")
			.all(pool.name);
		return {
			name: pool.name,
			slots: pool.slots,
			grants: grants(db, pool.name),
			waiters: waiters.map((entry) => waiterSchema.parse(document(entry))),
			takeovers: history.map((entry) => takeoverSchema.parse(document(entry))),
		};
	});
}

export function grants(db: Database, name: string): Grant[] {
	return db
		.query("SELECT document FROM grants WHERE name = ? ORDER BY slot")
		.all(name)
		.map((entry) => grantSchema.parse(document(entry)));
}

/** A report or takeover may have raced the child probe. Change only this token's child evidence. */
export function recordChild(db: Database, grant: Grant, child: ProcessIdentity): void {
	db.query(`
		UPDATE grants SET document = json_set(document, '$.child', json(?))
		WHERE name = ? AND token = ? AND owner = ?
	`).run(JSON.stringify(child), grant.name, grant.token, grant.owner);
}

export function declare(db: Database, name: string, slots: number): void {
	db.query(`INSERT INTO pools (name, slots) VALUES (?, ?)
		ON CONFLICT(name) DO UPDATE SET slots = excluded.slots`).run(name, slots);
}

/** Refreshing a polling lease must never change its FIFO position. */
export function heartbeat(
	db: Database,
	name: string,
	lease: { waiter: Waiter; expires: number },
): void {
	db.query(`
		INSERT INTO waiters (name, id, document, expires) VALUES (?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET expires = excluded.expires
	`).run(name, lease.waiter.id, JSON.stringify(lease.waiter), lease.expires);
}

export function abandon(db: Database, id: string): void {
	db.query("DELETE FROM waiters WHERE id = ?").run(id);
}

export function prune(db: Database, now: number): void {
	db.query("DELETE FROM waiters WHERE expires <= ?").run(now);
}

export function insertGrant(db: Database, grant: Grant): void {
	db.query("INSERT INTO grants (document) VALUES (?)").run(JSON.stringify(grant));
}

export function removeGrant(db: Database, grant: Grant): boolean {
	return (
		db
			.query("DELETE FROM grants WHERE name = ? AND token = ? AND owner = ?")
			.run(grant.name, grant.token, grant.owner).changes === ONE_ROW
	);
}

export function recordTakeover(db: Database, event: Takeover): void {
	const { name } = event.previous;
	db.query("INSERT INTO takeovers (name, document) VALUES (?, ?)").run(name, JSON.stringify(event));
	db.query(`DELETE FROM takeovers WHERE id IN (
			SELECT id FROM takeovers WHERE name = ? ORDER BY id DESC LIMIT -1 OFFSET ?
		)`).run(name, HISTORY_LIMIT);
}

// --- Private functions ---

function version(db: Database): number {
	const { user_version: stamp } = versionSchema.parse(db.query("PRAGMA user_version").get());
	if (stamp !== UNINITIALIZED && stamp !== SCHEMA_VERSION) {
		throw new QlockError(
			"unsupported_schema",
			`Unsupported resource schema ${stamp}`,
			EXIT.failure,
		);
	}
	return stamp;
}

function document(row: unknown): unknown {
	return JSON.parse(documentSchema.parse(row).document);
}

function initialize(db: Database): void {
	db.run(`
		CREATE TABLE pools (
			name TEXT PRIMARY KEY,
			slots INTEGER NOT NULL CHECK (slots > 0)
		);
		CREATE TABLE grants (
			document TEXT NOT NULL,
			name TEXT GENERATED ALWAYS AS (json_extract(document, '$.name')) NOT NULL,
			slot INTEGER GENERATED ALWAYS AS (json_extract(document, '$.slot')) NOT NULL,
			token TEXT GENERATED ALWAYS AS (json_extract(document, '$.token')) NOT NULL UNIQUE,
			owner TEXT GENERATED ALWAYS AS (json_extract(document, '$.owner')) NOT NULL,
			UNIQUE (name, slot)
		);
		CREATE UNIQUE INDEX session_owner ON grants (name, owner)
		WHERE json_extract(document, '$.lifetime') = 'session';
		CREATE TABLE waiters (
			position INTEGER PRIMARY KEY,
			name TEXT NOT NULL,
			id TEXT NOT NULL UNIQUE,
			document TEXT NOT NULL,
			expires INTEGER NOT NULL
		);
		CREATE INDEX pool_waiters ON waiters (name, position);
		CREATE TABLE takeovers (
			id INTEGER PRIMARY KEY,
			name TEXT NOT NULL,
			document TEXT NOT NULL
		);
		CREATE INDEX pool_history ON takeovers (name, id);
		PRAGMA user_version = ${SCHEMA_VERSION};
	`);
}

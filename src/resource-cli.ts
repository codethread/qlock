import { EXIT, QlockError } from "./queue.ts";
import type { Grant, Resource } from "./resource-store.ts";
import type { ResourceRequest, ResourceResult } from "./resources.ts";
import type { Command } from "commander";
import { z } from "zod";

const MAX_OWNER = 128;
const MAX_REASON = 500;
const MAX_STATUS = 1000;
const NONEMPTY = 1;
const FIRST = 0;
const HEX = 16;
const ESCAPE_WIDTH = 4;
const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u);
const ownerSchema = text(MAX_OWNER);
const reasonSchema = text(MAX_REASON);
const tokenSchema = z.string().min(NONEMPTY);
const SECOND_MS = 1000;
const waitSchema = z
	.string()
	.regex(/^\d+$/u)
	.transform(Number)
	.pipe(z.int().max(Math.floor(Number.MAX_SAFE_INTEGER / SECOND_MS)));
const slotsSchema = z
	.string()
	.regex(/^\d+$/u)
	.transform(Number)
	.pipe(z.int().positive())
	.optional();

interface NamedOptions {
	/** Print a single machine-readable document. */
	json?: boolean;
	/** Explicit owner, overriding QLOCK_OWNER. */
	owner?: string;
	/** Supplied on hold or take. */
	reason?: string;
	/** Observed grant on take. */
	expect?: string;
	/** Original grant on other operations. */
	token?: string;
	/** Opaque progress text. */
	status?: string;
	/** Explicit capacity. */
	slots?: string;
	/** Bounded FIFO wait in whole seconds. */
	wait?: string;
}

export function registerResources(
	program: Command,
	action: (request: ResourceRequest, json: boolean) => Promise<void>,
): void {
	const named = (kind: string, description: string) =>
		program
			.command(kind)
			.description(description)
			.argument("<name>", "Named resource")
			.option("--json", "One JSON result or error")
			.option("--owner <id>", "Owner ID (defaults to QLOCK_OWNER)");
	named("hold", "Claim a named session slot")
		.option("-w, --wait <seconds>", "Bounded FIFO wait; timeout abandons the request", "0")
		.option("--slots <count>", "Declare capacity when idle")
		.requiredOption("--reason <text>", "Why this slot is needed")
		.action((value: string, options: NamedOptions) => {
			const name = resourceName(value);
			return action(
				{
					kind: "hold",
					name,
					owner: ownerId(options),
					reason: parse(reasonSchema, options.reason, "reason"),
					wait: parse(waitSchema, options.wait, "wait"),
					slots: parse(slotsSchema, options.slots, "slots"),
				},
				options.json === true,
			);
		});
	named("take", "Replace a grant and begin recovery")
		.requiredOption("--expect <token>", "Exact grant to displace")
		.requiredOption("--reason <text>", "Why recovery is necessary")
		.action((value: string, options: NamedOptions) =>
			action(
				{
					kind: "take",
					name: resourceName(value),
					owner: ownerId(options),
					reason: parse(reasonSchema, options.reason, "reason"),
					token: parse(tokenSchema, options.expect, "expect"),
				},
				options.json === true,
			),
		);
	for (const [kind, description] of [
		["check", "Verify a token and optionally its owner"],
		["report", "Record a status on the current grant"],
		["activate", "Confirm recovery is complete"],
		["release", "End an exact session grant"],
	] as const) {
		const command = named(kind, description).requiredOption("--token <token>", "Exact grant ID");
		if (kind === "report") {
			command.requiredOption("--status <text>", "Opaque progress text");
		}
		command.action((value: string, options: NamedOptions) => {
			const name = resourceName(value);
			const token = parse(tokenSchema, options.token, "token");

			if (kind === "check") {
				return action(
					{
						kind,
						name,
						token,
						owner: parse(ownerSchema.optional(), options.owner ?? process.env.QLOCK_OWNER, "owner"),
					},
					options.json === true,
				);
			}
			const owner = ownerId(options);
			if (kind === "report") {
				return action(
					{
						kind,
						name,
						token,
						owner,
						status: parse(z.string().max(MAX_STATUS), options.status, "status"),
					},
					options.json === true,
				);
			}
			return action({ kind, name, token, owner }, options.json === true);
		});
	}
}

export function resourceCommand(
	options: { resource?: string; slots?: string; owner?: string; wait: number; timeoutCode: number },
	command: string[],
): ResourceRequest {
	return {
		kind: "exec",
		name: parse(nameSchema, options.resource, "resource name"),
		slots: parse(slotsSchema, options.slots, "slots"),
		owner: parse(
			ownerSchema,
			options.owner ?? process.env.QLOCK_OWNER ?? `exec:${process.pid}`,
			"owner",
		),
		reason: parse(reasonSchema, command.join(" "), "command reason"),
		command,
		wait: options.wait,
		timeoutCode: options.timeoutCode,
	};
}

export function optionalName(value: string | undefined): string | undefined {
	return parse(nameSchema.optional(), value, "resource name");
}

function resourceName(value: string): string {
	return parse(nameSchema, value, "resource name");
}

export function renderResource(
	result: Exclude<ResourceResult, { kind: "executed" }>,
	json: boolean,
): string {
	if (json) {
		return `${JSON.stringify({ ok: true, ...result })}\n`;
	}
	if (result.kind === "resources") {
		return `db ${safe(result.db)}\n${result.resources.map(describePool).join("")}`;
	}
	let output = `${result.kind} ${describeGrant(result)}\n`;
	if (result.kind === "take") {
		output += `displaced ${describeGrant(result.previous)}\n`;
	}
	return output;
}

export function describeGrant(grant: Grant): string {
	const { name, slot, owner, reason, at, cwd, token, phase, lifetime } = grant;
	let line = `${name} slot ${slot} ${lifetime} ${phase} owner ${owner} token ${token} at ${at} (${cwd}): ${reason}`;
	if (grant.lifetime === "command") {
		line += ` runner ${JSON.stringify(grant.runner)} child ${JSON.stringify(grant.child)}`;
	}
	if (grant.status !== undefined) {
		line += ` status at ${grant.statusAt}: ${grant.status}`;
	}
	return safe(line);
}

export function safe(value: string): string {
	return value.replaceAll(
		/\p{Cc}/gu,
		(character) => `\\u${character.codePointAt(FIRST)!.toString(HEX).padStart(ESCAPE_WIDTH, "0")}`,
	);
}

// --- Private functions ---

function describePool(pool: Resource): string {
	const lines = [`${pool.name}: ${pool.slots} slots`, ...pool.grants.map(describeGrant)];
	for (const waiter of pool.waiters) {
		lines.push(
			safe(
				`waiting ${waiter.lifetime} owner ${waiter.owner} at ${waiter.at} (${waiter.cwd}): ${waiter.reason}`,
			),
		);
	}
	for (const { previous, displacedBy } of pool.takeovers) {
		lines.push(`displaced ${describeGrant(previous)} by ${safe(JSON.stringify(displacedBy))}`);
	}
	return `${lines.join("\n")}\n`;
}

function ownerId(options: NamedOptions): string {
	return parse(
		ownerSchema,
		options.owner ?? process.env.QLOCK_OWNER,
		"owner (set --owner or QLOCK_OWNER)",
	);
}

function text(max: number) {
	return z
		.string()
		.max(max)
		.refine((value) => value.trim().length >= NONEMPTY);
}

function parse<Value>(schema: z.ZodType<Value>, value: unknown, label: string): Value {
	const result = schema.safeParse(value);
	if (!result.success) {
		throw new QlockError(
			"usage",
			`Invalid ${label}: ${result.error.issues[FIRST]?.message}`,
			EXIT.usage,
		);
	}
	return result.data;
}

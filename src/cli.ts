import { Command, CommanderError, InvalidArgumentError, Option } from "commander";
import type { Dependencies, Outcome, Request, TicketRequest } from "./run.ts";
import { EXIT, QlockError, READY_WINDOW_MS } from "./queue.ts";
import type { ResourceRequest, ResourceResult } from "./resources.ts";
import {
	changelogHistorySchema,
	changelogQuerySchema,
	changelogSchema,
	queryChangelog,
	renderChangelog,
} from "@codethread/cli-changelog";
import {
	describeGrant,
	optionalName,
	registerResources,
	renderResource,
	resourceCommand,
	safe,
} from "./resource-cli.ts";
import { normalizeError, runRequest } from "./run.ts";
import type { SkillProvider } from "skills-handler";
import type { Ticket } from "./queue.ts";
import changelog from "../changelog.json";
import { registerSkills } from "./skills.ts";
import { version } from "../package.json";

const FIRST = 0;
const AFTER_FIRST = 1;
const MAX_EXIT_CODE = 255;
const FOREVER = -1;
const SECONDS = 1000;
// eslint-disable-next-line unicorn/no-null -- The public queue contract uses null for the ordinary FIFO lane.
const ORDINARY = null;
const EXEC_HELP = `
  qlock exec --lock /tmp/check.lock -w 180 -- bun run check
  # Queue wait timeout (-w, not command runtime): exit 75; stderr:
  qlock: Ticket 42 still queued (#2/2); resume with --ticket 42 before --
  qlock exec --lock /tmp/check.lock -w 180 --ticket 42 -- bun run check
--ticket keeps your place; omit it to join again.
No background execution. Ready tickets expire after 30s.
`;

export interface CliDependencies extends Dependencies {
	/** Named resources use their own database, not a legacy queue. */
	runResource: (request: ResourceRequest) => Promise<ResourceResult>;
	/** Load bundled instructions only when a skills command needs them. */
	loadSkills: () => Promise<SkillProvider>;
}

interface TargetOptions {
	/** Explicit caller-supplied lock path. */
	lock?: string;
	/** Normalized destination ref instead of an explicit lock path. */
	mergeTarget?: string;
}

interface StatusOptions extends TargetOptions {
	/** Machine metadata selection. */
	json?: boolean;
}

interface ExecOptions extends TargetOptions {
	/** Named pool rather than a ticketed queue. */
	resource?: string;
	/** Named pool declaration. */
	slots?: string;
	/** Named command owner. */
	owner?: string;
	/** Whole seconds to wait; -1 waits forever. */
	wait: number;
	/** Exit status when the wait times out. */
	timeoutCode: number;
	/** Supplied only when resuming an existing ticket. */
	ticket?: number;
	/** Urgent-lane justification for a new ticket; conflicts with ticket. */
	urgent?: string;
}

/** Own parsing and output only; queue and process work uses injected dependencies. */
export async function runCli(argv: readonly string[], deps: CliDependencies): Promise<number> {
	let exitCode: number = EXIT.success;
	const program = createProgram(deps, async (request, json) => {
		const result = await dispatch(request, deps);
		if (result.kind === "executed") {
			exitCode = result.code;
		} else if (result.kind === "status") {
			writeResult(result, json, deps);
		} else {
			deps.stdout(renderResource(result, json));
		}
	});
	let selected = program;
	const select = (_parent: Command, subcommand: Command) => {
		selected = subcommand;
	};
	for (const command of [program, ...program.commands]) {
		command.hook("preSubcommand", select);
	}
	try {
		await program.parseAsync(argv, { from: "user" });
		return exitCode;
	} catch (error) {
		return reportFailure(error, selected.optsWithGlobals<StatusOptions>(), deps);
	}
}

// --- Private functions ---

function dispatch(
	request: Request | ResourceRequest,
	deps: CliDependencies,
): Promise<Outcome | ResourceResult> {
	if ("target" in request) {
		return runRequest(request, deps);
	}
	return deps.runResource(request);
}

function createProgram(
	deps: CliDependencies,
	action: (request: Request | ResourceRequest, json: boolean) => Promise<void>,
): Command {
	const program = new Command()
		.name("qlock")
		.version(version)
		.description("Local ticketed queues and named resource pools")
		.enablePositionalOptions()
		.addHelpText("after", EXEC_HELP)
		.configureOutput({ writeOut: deps.stdout, writeErr: () => {} })
		.exitOverride();

	program
		.command("changelog")
		.description(
			"Read embedded history offline; defaults to the latest recorded release at or below this executable version",
		)
		.summary("Read offline release history")
		.option("--since <version>", "Releases newer than this stable version (exclusive)")
		.option("--release <version>", "Read one exact recorded release; cannot combine with --since")
		.option("--limit <count>", "Changes per page (1–100, default 20)")
		.option("--offset <count>", "Skip matching changes (default 0)")
		.option("--schema", "Print the successful JSON response schema")
		.option("--json", "Emit one JSON document with silent stderr")
		.action(function changelogCommand(this: Command) {
			const options = this.optsWithGlobals();
			if (options["schema"] === true) {
				deps.stdout(
					`${JSON.stringify({ ok: true, kind: "changelog_schema", schema: changelogSchema() })}\n`,
				);
				return;
			}
			const page = queryChangelog(
				{ tool: "qlock", version },
				changelogHistorySchema.parse(changelog),
				changelogQuerySchema.parse(options),
			);
			let output = renderChangelog(page);
			if (options["json"] === true) {
				output = `${JSON.stringify(page)}\n`;
			}
			deps.stdout(output);
		});

	queueCommand(program.command("exec"))
		.description("Queue and run a command")
		.addOption(
			new Option("--resource <name>", "Named pool; timeout abandons the wait").conflicts([
				"lock",
				"mergeTarget",
				"ticket",
				"urgent",
			]),
		)
		.option("--slots <count>", "Declare idle pool capacity")
		.option("--owner <id>", "Pool owner (QLOCK_OWNER or exec:PID)")
		.usage("[options] -- <command> [args...]")
		.argument("<command>", "Executable to run", nonblank)
		.argument("[args...]", "Arguments passed to the command")
		.addHelpText(
			"after",
			`${EXEC_HELP}A gone ticket exits 3; a queue timeout exits 75 unless --timeout-code overrides it.
Child exit codes pass through and can overlap these codes; use qlock's diagnostic to distinguish them.`,
		)
		.requiredOption(
			"-w, --wait <seconds>",
			"Queue wait in whole seconds; -1 waits forever",
			(value) => integer(value, FOREVER, Math.floor(Number.MAX_SAFE_INTEGER / SECONDS)),
		)
		.option(
			"-E, --timeout-code <code>",
			"Wait-timeout exit status",
			(value) => integer(value, AFTER_FIRST, MAX_EXIT_CODE),
			EXIT.queued,
		)
		.option("--ticket <id>", "Resume this ticket instead of joining again", (value) =>
			integer(value, AFTER_FIRST, Number.MAX_SAFE_INTEGER),
		)
		.addOption(
			new Option("--urgent <reason>", "Join the urgent lane with a new ticket")
				.conflicts("ticket")
				.argParser(nonblank),
		)
		.action(async function exec(this: Command, command: string, args: string[]) {
			const options = this.opts<ExecOptions>();
			if (options.resource !== undefined) {
				await action(resourceCommand(options, [command, ...args]), false);
				return;
			}
			if (options.owner !== undefined || options.slots !== undefined) {
				usage("--owner and --slots require --resource");
			}
			let ticket: TicketRequest = { kind: "new", urgent: options.urgent ?? ORDINARY };
			if (options.ticket !== undefined) {
				ticket = { kind: "existing", id: options.ticket };
			}
			await action(
				{
					target: lockTarget(options),
					operation: {
						kind: "exec",
						command: [command, ...args],
						ticket,
						waitSeconds: options.wait,
						timeoutCode: options.timeoutCode,
					},
				},
				false,
			);
		});
	registerResources(program, action);
	queueCommand(program.command("status"))
		.description("Inspect named pools or a ticketed queue")
		.argument("[name]", "Show only this named resource")
		.option("--json", "One JSON result or error; put first")
		.addHelpText(
			"after",
			"\nExamples:\n  qlock status --json simulator\n  qlock status --json --lock /tmp/check.lock\n",
		)
		.action(async function status(this: Command, name: string | undefined) {
			const options = this.opts<StatusOptions>();
			if (options.lock === undefined && options.mergeTarget === undefined) {
				await action({ kind: "resources", name: optionalName(name) }, options.json === true);
				return;
			}
			if (name !== undefined) {
				usage("resource name conflicts with --lock or --merge-target");
			}
			await action(
				{ target: lockTarget(options), operation: { kind: "status" } },
				options.json === true,
			);
		});
	registerSkills(program, deps.stdout, deps.loadSkills);
	return program;
}

function queueCommand(command: Command): Command {
	return command
		.addOption(
			new Option("--lock <path>", "Queue lock path").conflicts("mergeTarget").argParser(nonblank),
		)
		.option("--merge-target <branch>", "Merge queue; child target must match", branchRef);
}

function lockTarget(options: TargetOptions): Request["target"] {
	if (options.mergeTarget !== undefined) {
		return { kind: "merge", ref: options.mergeTarget };
	}
	if (options.lock === undefined) {
		usage("provide --lock <path>, --merge-target <branch> or --resource <name>");
	}
	return { kind: "path", path: options.lock };
}

function integer(value: string, minimum: number, maximum: number): number {
	const result = Number(value);
	if (
		!/^-?\d+$/u.test(value) ||
		!Number.isSafeInteger(result) ||
		result < minimum ||
		result > maximum
	) {
		throw new InvalidArgumentError(`must be a whole number from ${minimum} to ${maximum}`);
	}
	return result;
}

function nonblank(value: string): string {
	if (!value.trim()) {
		throw new InvalidArgumentError("must not be blank");
	}
	return value;
}

function branchRef(value: string): string {
	if (!value || (value.startsWith("refs/") && !value.startsWith("refs/heads/"))) {
		throw new InvalidArgumentError("requires a branch name or refs/heads/<branch>");
	}
	if (value.startsWith("refs/heads/")) {
		return value;
	}
	return `refs/heads/${value}`;
}

// eslint-disable-next-line max-statements -- Keep the single JSON and text failure boundary together.
function reportFailure(error: unknown, options: StatusOptions, deps: Dependencies): number {
	if (error instanceof CommanderError && error.exitCode === EXIT.success) {
		return EXIT.success;
	}
	let failure = normalizeError(error);
	if (error instanceof CommanderError) {
		failure = new QlockError("usage", error.message, EXIT.usage);
	}
	if (options.json === true) {
		deps.stdout(
			`${JSON.stringify({
				ok: false,
				kind: "error",
				reason: failure.reason,
				message: failure.message,
				target: unresolvedTarget(options, failure.context.lock),
				...failure.context,
			})}\n`,
		);
	} else {
		deps.stderr(`qlock: ${safe(failure.message)}\n`);
		for (const holder of failure.context.holders ?? []) {
			deps.stderr(`holder ${describeGrant(holder)}\n`);
		}
		if (failure.context.displacedBy) {
			deps.stderr(`displaced by ${safe(JSON.stringify(failure.context.displacedBy))}\n`);
		}
	}
	return failure.exitCode;
}

/** Preserve parsed selectors without presenting them as an already-resolved queue. */
function unresolvedTarget(
	options: TargetOptions,
	resolvedLock: string | undefined,
): TargetOptions | undefined {
	if (resolvedLock !== undefined) {
		return undefined;
	}
	const target: TargetOptions = {};
	if (options.lock !== undefined) {
		target.lock = options.lock;
	}
	if (options.mergeTarget !== undefined) {
		target.mergeTarget = options.mergeTarget;
	}
	if (target.lock === undefined && target.mergeTarget === undefined) {
		return undefined;
	}
	return target;
}

function writeResult(
	result: Exclude<Outcome, { kind: "executed" }>,
	json: boolean,
	deps: Dependencies,
): void {
	if (json) {
		deps.stdout(`${JSON.stringify({ ok: true, ...result })}\n`);
		return;
	}
	if (result.tickets.length === FIRST) {
		deps.stdout("free\n");
	} else {
		deps.stdout(
			result.tickets
				.map((ticket, index) => `#${index + AFTER_FIRST} ${describeTicket(ticket, deps.now())}\n`)
				.join(""),
		);
	}
}

function describeTicket(ticket: Ticket, now: number): string {
	let state: string = ticket.state;
	if (ticket.state === "running") {
		state = `running pid ${ticket.pid} ${JSON.stringify(ticket.command)}`;
	}
	if (ticket.state === "ready") {
		state = `ready, ${Math.max(FIRST, Math.ceil((READY_WINDOW_MS - now + ticket.readyAt) / SECONDS))}s left to exec`;
	}
	let urgent = "";
	if (ticket.urgent !== null) {
		urgent = ` [urgent: ${ticket.urgent}]`;
	}
	return `ticket ${ticket.id} ${state} (${ticket.cwd})${urgent}`;
}

function usage(message: string): never {
	throw new QlockError("usage", message, EXIT.usage);
}

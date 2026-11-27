/**
 * Subprocess worker launch — the yt-edit `pi -e <ext> -p` pattern (L2).
 *
 * NOT the subagents extension: that uses `--no-session --mode json`, which would defeat
 * decision 11's requirement that every worker be an ordinary recorded GLOBAL session. We
 * spawn a plain headless `pi` with no `--session-dir`, so the run is recorded under the
 * project path in `~/.pi/agent/sessions` and is openable in the session browser.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import type { ConfiguredModel } from "../config.js";
import { runCostPath, runResultPath } from "./runs.js";

/** Repo root = two levels up from src/spawn/. The shared agent extension lives at agent/index.ts. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const AGENT_EXTENSION_PATH = join(REPO_ROOT, "agent", "index.ts");

export function modelArg(model: ConfiguredModel): string {
	if (model.id.startsWith(`${model.provider}/`)) {
		return model.id;
	}
	return `${model.provider}/${model.id}`;
}

/** Resolve the `pi` entry point (subagents' trick), falling back to `pi` on PATH. */
export function resolvePiBinary(): { command: string; baseArgs: string[] } {
	const entry = process.argv[1];
	if (entry) {
		try {
			const realEntry = realpathSync(entry);
			if (/\.(?:mjs|cjs|js)$/i.test(realEntry)) {
				return { command: process.execPath, baseArgs: [realEntry] };
			}
		} catch {
			// fall through
		}
	}
	return { command: "pi", baseArgs: [] };
}

export function buildWorkerArgv(opts: {
	model: ConfiguredModel;
	sessionName: string;
	kickoffPrompt: string;
	agentExtensionPath?: string;
	/**
	 * Absolute path to a file holding the kickoff prompt. When set, the prompt is delivered as a
	 * `@file` argument instead of inline `-p` text, so argv carries only a short path.
	 *
	 * This exists because Windows aborts `spawn()` with ENAMETOOLONG once a single argv element
	 * passes ~32.7k chars. Observer chunks and consolidator batches both blow past that, and the
	 * consolidator prompt embeds INDEX.md + JOURNEY.md, which GROW as memory succeeds — so inline
	 * delivery gets worse over time. pi expands `@file` itself (cli/file-processor.js), so the
	 * argv ceiling no longer applies at all. Verified end-to-end: a 42,357-char prompt throws
	 * ENAMETOOLONG inline and exits 0 via `@file`.
	 */
	promptFile?: string;
}): string[] {
	const pi = resolvePiBinary();
	const args = [
		...pi.baseArgs,
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--no-builtin-tools",
		"--model",
		modelArg(opts.model),
	];
	if (opts.model.thinking) args.push("--thinking", opts.model.thinking);
	args.push("-e", opts.agentExtensionPath ?? AGENT_EXTENSION_PATH);
	args.push("-n", opts.sessionName);
	// `-p` is kept in both branches: it is what puts pi into non-interactive print mode. Without it
	// the worker would go interactive and idle until spawnWorker's WORKER_TIMEOUT_MS wall clock fires.
	args.push("-p", opts.promptFile ? `@${opts.promptFile}` : opts.kickoffPrompt);
	return [pi.command, ...args];
}

export type WorkerExit = { code: number | null; signal: NodeJS.Signals | null; stderr: string };

/**
 * Wall-clock cap on one worker run. There was previously NO timeout: a worker that never exited
 * stayed in `observersInFlight`, pinned a concurrency slot, and `whenObserversIdle` never
 * resolved — compaction blocked forever and the main session's context grew unbounded.
 *
 * Observed real runs: consolidator up to ~8m40s, observers much faster, so 20 min keeps >2x
 * headroom. A timeout is reported as NON-ZERO on purpose: the consolidator tombstones its whole
 * batch on a clean exit, so a synthetic code 0 would destroy observations (non-zero preserves the
 * batch and retries it later). Do not shorten this.
 */
export const WORKER_TIMEOUT_MS = 20 * 60 * 1000;

/** Grace period between SIGTERM and the SIGKILL escalation. */
const KILL_ESCALATION_MS = 3000;

/**
 * Spawn a headless worker; resolve when it exits. Workers run in their master session's
 * `.memory/<sessionId>/` root (not the project cwd) so pi keys the run into a distinct global
 * session bucket and it never clutters the project's `/resume` picker. The root is ensured to
 * exist before spawn — `spawn()` would ENOENT otherwise (the memory root is created lazily on
 * first durable write when there is no parent to seed).
 */
export function spawnWorker(opts: {
	argv: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}): Promise<WorkerExit> {
	const [command, ...rest] = opts.argv;
	mkdirSync(opts.cwd, { recursive: true });
	return new Promise<WorkerExit>((resolvePromise) => {
		let stderr = "";
		let proc: ChildProcess;
		// `settled` means the promise is resolved (finish ran). `exited` means the child actually
		// reported an exit ("close"/"error"). They are NOT interchangeable, and conflating them was
		// the H5a bug: `proc.killed` only means "a signal was SENT", so it is already true right
		// after SIGTERM (measured: killed=true, exitCode=null) and `if (!proc.killed)` could never
		// reach the SIGKILL. Escalation therefore keys off `exited`, which stays false for a child
		// that ignores SIGTERM — including one that timed out, where we still want the SIGKILL.
		let settled = false;
		let exited = false;
		let escalationTimer: ReturnType<typeof setTimeout> | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

		const finish = (exit: WorkerExit) => {
			if (settled) return;
			settled = true;
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
				timeoutTimer = undefined;
			}
			resolvePromise(exit);
		};

		const kill = () => {
			if (settled) return;
			proc.kill("SIGTERM");
			escalationTimer = setTimeout(() => {
				if (!exited) proc.kill("SIGKILL");
			}, KILL_ESCALATION_MS);
			escalationTimer.unref?.();
		};

		try {
			proc = spawn(command, rest, {
				cwd: opts.cwd,
				env: opts.env,
				stdio: ["ignore", "ignore", "pipe"],
			});
		} catch (error) {
			// spawn() throws SYNCHRONOUSLY on ENAMETOOLONG/ENOENT-class failures (a huge single
			// argv element, e.g. an over-long -p prompt). Route it through the same WorkerExit
			// shape as an async "error" event so callers get a normal exit code, not a rejection.
			finish({
				code: 1,
				signal: null,
				stderr: stderr || `spawn failed: ${error instanceof Error ? error.message : String(error)}`,
			});
			return;
		}
		proc.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		// A failed spawn fires BOTH "error" and "close" (observed code -4058 on Windows); the
		// settled flag collapses that harmless double-resolve into one.
		proc.on("error", () => {
			exited = true;
			finish({ code: 1, signal: null, stderr: stderr || "spawn error" });
		});
		proc.on("close", (code, signal) => {
			exited = true;
			if (escalationTimer) {
				clearTimeout(escalationTimer);
				escalationTimer = undefined;
			}
			finish({ code, signal, stderr });
		});

		// Unconditional: the only caller shape is a worker that must never outlive its slot.
		timeoutTimer = setTimeout(() => {
			kill();
			finish({
				code: 1,
				signal: null,
				stderr: stderr || `worker timed out after ${WORKER_TIMEOUT_MS}ms`,
			});
		}, WORKER_TIMEOUT_MS);
		timeoutTimer.unref?.();

		if (opts.signal) {
			if (opts.signal.aborted) kill();
			else opts.signal.addEventListener("abort", kill, { once: true });
		}
	});
}

export type ObserverLaunchEnv = {
	/** Absolute `.memory/<sessionId>/` root — IPC files and the consolidator sandbox live here. */
	memoryRoot: string;
	runId: string;
};

/**
 * Build the env a worker subprocess needs to write its result file. The chunk itself is NOT
 * passed via env/file — it is the `pi -p` prompt (recorded user message) so the run stays
 * faithfully inspectable on resume.
 */
export function buildWorkerEnv(role: "observer" | "consolidator", opts: ObserverLaunchEnv): NodeJS.ProcessEnv {
	return {
		...process.env,
		OM_WORKER: role,
		OM_RUN_ID: opts.runId,
		OM_RESULT_PATH: runResultPath(opts.memoryRoot, opts.runId),
		// Per-run cost handoff: the worker extension writes pi's built-in usage.cost.total here.
		OM_COST_PATH: runCostPath(opts.memoryRoot, opts.runId),
		// Sandbox root for the consolidator's scoped file tools (design risk 6).
		OM_MEMORY_DIR: opts.memoryRoot,
	};
}

/**
 * File-based IPC between the in-process orchestrator and subprocess workers.
 *
 * A subprocess cannot append to the master's ledger, so it writes its output to a transient
 * result file under `<project>/.memory/.runs/<runId>.json`. The orchestrator reads + validates
 * it after the process exits, then commits to the right tier (observations → ledger).
 *
 * Worker recordings themselves live in pi's GLOBAL session store, not here (decision 11).
 * `.memory/.runs/` clutter is reclaimed by `gcRuns` (age-based sweep at session start).
 */
import { readFileSync, readdirSync, statSync, unlinkSync, type Dirent } from "node:fs";
import { join } from "node:path";
// Shared with the memory substrate so retry/cleanup semantics exist exactly once.
import { atomicWrite } from "../memory/paths.js";

/** What the observer model emits, before the orchestrator re-derives precise timestamp-ids. */
export type RawObservation = {
	timestamp: string; // "YYYY-MM-DD HH:MM"
	content: string;
};

export type ObserverRunResult = {
	observations: RawObservation[];
};

export function runsDir(root: string): string {
	return join(root, ".runs");
}

export function runResultPath(root: string, runId: string): string {
	return join(runsDir(root), `${runId}.result.json`);
}

/**
 * Per-run cost handoff file. Written by the worker EXTENSION (never the model) from pi's
 * built-in `usage.cost.total`, read by the orchestrator after the process exits. Uniform
 * across roles — the consolidator has no observations result file but still reports cost here.
 */
export function runCostPath(root: string, runId: string): string {
	return join(runsDir(root), `${runId}.cost.json`);
}

/**
 * Per-run kickoff-prompt file. The worker prompt is written here and passed to pi as `@<path>`
 * instead of inline `-p` text, because a consolidator prompt (batch + INDEX.md + JOURNEY.md)
 * exceeds the Windows single-argv limit and aborts spawn() with ENAMETOOLONG.
 */
export function runPromptPath(root: string, runId: string): string {
	return join(runsDir(root), `${runId}.prompt.md`);
}

export type WorkerCostResult = {
	costUsd: number;
};

/**
 * Shape of every file the run IPC leaves behind: `<runId>.<suffix>`, e.g.
 * `<runId>.prompt.md`, `<runId>.result.json`, `<runId>.cost.json`, or a leaked atomicWrite temp
 * `<runId>.cost.json.tmp-<pid>-<ts>`. A leading dot never matches, so hidden files are left alone.
 */
const RUN_ARTIFACT_RE = /^[^.][^.]*\..+$/;

/**
 * Age-based sweep of `<root>/.runs/`. Deletes every regular file whose mtime is older than
 * `maxAgeMs` and returns the number of files actually deleted.
 *
 * Deliberately age-based ONLY — never "keep the last N runs". The same session id can be resumed
 * in a second window, so the newest N files may belong to a run that is still alive; dropping its
 * result file would silently lose observations. Conversely, `spawnWorker` historically had no
 * timeout, so anything older than the threshold belongs to a worker that is dead or hung.
 *
 * Failures are swallowed per file: a file held open by Windows/antivirus (EPERM) or already gone
 * (ENOENT) must not abort the sweep. Directories are never entered or deleted. Cheap and
 * synchronous by design — it runs inside the `session_start` handler.
 */
export function gcRuns(root: string, maxAgeMs: number): number {
	const dir = runsDir(root);
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return 0; // no `.runs/` yet: nothing to reclaim
	}
	const cutoff = Date.now() - maxAgeMs;
	let deleted = 0;
	for (const entry of entries) {
		// `isFile()` is false for directories AND symlinks: we only ever unlink regular files.
		if (!entry.isFile() || !RUN_ARTIFACT_RE.test(entry.name)) continue;
		const path = join(dir, entry.name);
		let mtimeMs: number;
		try {
			mtimeMs = statSync(path).mtimeMs;
		} catch {
			continue; // raced away between readdir and stat
		}
		if (mtimeMs >= cutoff) continue;
		try {
			unlinkSync(path);
			deleted += 1;
		} catch {
			// Locked (EPERM/EBUSY on Windows) or already removed by someone else.
		}
	}
	return deleted;
}

export function writeWorkerCost(path: string, cost: WorkerCostResult): void {
	atomicWrite(path, JSON.stringify(cost));
}

/** Best-effort read of a worker cost file; returns undefined on missing/malformed input. */
export function readWorkerCost(path: string): WorkerCostResult | undefined {
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		if (!raw || typeof raw !== "object") return undefined;
		const cost = (raw as { costUsd?: unknown }).costUsd;
		if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return undefined;
		return { costUsd: cost };
	} catch {
		return undefined;
	}
}

function isRawObservation(value: unknown): value is RawObservation {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return typeof v.timestamp === "string" && typeof v.content === "string" && v.content.trim().length > 0;
}

/** Parse + validate an observer result file. Throws on malformed input. */
export function readObserverResult(path: string): ObserverRunResult {
	const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown;
	if (!raw || typeof raw !== "object" || !Array.isArray((raw as { observations?: unknown }).observations)) {
		throw new Error("observer result missing observations array");
	}
	const observations = (raw as { observations: unknown[] }).observations.filter(isRawObservation);
	return { observations };
}

export function writeObserverResult(path: string, result: ObserverRunResult): void {
	atomicWrite(path, JSON.stringify(result));
}

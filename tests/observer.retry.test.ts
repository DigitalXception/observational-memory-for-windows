/**
 * H5b: bounded in-place retry of a failed observer chunk.
 *
 * The bug: `runtime.dispatchedCoversUpToId` is set at dispatch and never rolled back, and
 * `effectiveWatermarkId` = max(committed, dispatched). With `observerConcurrency > 1`, a chunk
 * that failed while its siblings committed sat BELOW the new watermark — the hole could never be
 * re-selected, so the chunk was lost permanently and the ledger falsely claimed coverage. A
 * restart does not heal it because `latestCoverageMarkerId` is max over committed markers.
 *
 * The fix retries INSIDE `dispatchObserver`, reusing the captured slice (so a retry can never
 * re-select a different range) and the same `runId` (so cost keeps accumulating under one run).
 *
 * These tests drive `dispatchObserver` directly against a mocked `spawnWorker`; the real
 * `buildWorkerArgv` / `buildWorkerEnv` are kept so the IPC paths and argv shape stay faithful.
 * The retry backoff is a real `setTimeout`, so the suite runs under fake timers and the driver
 * advances the clock instead of sleeping.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { rawMessage } from "./fixtures/session.js";
import { OM_OBSERVATIONS_RECORDED, selectSourceSlice, type Entry, type SourceSlice } from "../src/ledger/index.js";
import { Runtime } from "../src/runtime.js";

type SpawnOpts = { argv: string[]; cwd: string; env: NodeJS.ProcessEnv };
type SpawnExit = { code: number | null; stderr?: string };
type ScriptStep = (opts: SpawnOpts, attempt: number) => SpawnExit;

const h = vi.hoisted(() => ({
	calls: [] as SpawnOpts[],
	script: [] as ((opts: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv }, attempt: number) => { code: number | null; stderr?: string })[],
}));

vi.mock("../src/spawn/launch.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/spawn/launch.js")>();
	return {
		...actual,
		spawnWorker: async (opts: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv }) => {
			h.calls.push({ argv: opts.argv, cwd: opts.cwd, env: opts.env });
			const step = h.script[h.calls.length - 1];
			// An unscripted spawn is a bug in the test, not a valid attempt: fail loudly.
			const exit = step ? step(opts, h.calls.length) : { code: 1, stderr: "unscripted spawn" };
			return { code: exit.code, signal: null, stderr: exit.stderr ?? "" };
		},
	};
});

import { WORKER_TIMEOUT_MS } from "../src/spawn/launch.js";
import { runResultPath } from "../src/spawn/runs.js";
import {
	OBSERVER_MAX_ATTEMPTS,
	OBSERVER_RETRY_DELAY_MS,
	OBSERVER_RETRY_MAX_ELAPSED_MS,
	dispatchObserver,
} from "../src/hooks/observer-trigger.js";

let root: string;
let runtime: Runtime;
let branch: Entry[];
let slice: SourceSlice;
let appendEntry: ReturnType<typeof vi.fn>;

beforeEach(() => {
	vi.useFakeTimers();
	h.calls.length = 0;
	h.script.length = 0;

	root = mkdtempSync(join(tmpdir(), "om-observer-retry-"));
	runtime = new Runtime();
	runtime.enabled = true;
	runtime.memoryRoot = root;

	branch = [
		rawMessage("raw-1", "alpha chunk text one"),
		rawMessage("raw-2", "beta chunk text two"),
		rawMessage("raw-3", "gamma chunk text three"),
	] as unknown as Entry[];
	// One slice covering the whole branch: chunkTokens far above the branch's token estimate.
	slice = selectSourceSlice(branch, undefined, 10_000);
	expect(slice.coversUpToId).toBe("raw-3");

	appendEntry = vi.fn();
});

afterEach(() => {
	vi.useRealTimers();
	rmSync(root, { recursive: true, force: true });
});

function fakePi(): ExtensionAPI {
	return { appendEntry } as unknown as ExtensionAPI;
}

function fakeCtx() {
	return {
		hasUI: false,
		sessionManager: { getBranch: () => branch, getEntries: () => branch },
	};
}

/** Queue one scripted exit per attempt. */
function scripted(steps: ScriptStep[]): void {
	h.script.push(...steps);
}

/** Write a valid observer result file, as the worker extension does on record_observations. */
function writeResult(opts: SpawnOpts, observations: { timestamp: string; content: string }[]): void {
	writeFileSync(String(opts.env.OM_RESULT_PATH), JSON.stringify({ observations }));
}

function promptPathOf(call: SpawnOpts): string {
	const kickoff = call.argv.at(-1)!;
	expect(kickoff.startsWith("@")).toBe(true);
	return kickoff.slice(1);
}

/**
 * Await a dispatch while advancing the fake clock far enough to fire the retry backoff. The
 * promise settles between timer ticks, so the loop exits as soon as it resolves.
 */
async function drive(p: Promise<void>): Promise<void> {
	let settled = false;
	void p.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let ticks = 0; ticks < 40 && !settled; ticks++) {
		await vi.advanceTimersByTimeAsync(OBSERVER_RETRY_DELAY_MS + 1);
	}
	await p;
}

describe("dispatchObserver bounded retry (H5b)", () => {
	it("heals a failed chunk on retry and commits the captured slice exactly once", async () => {
		scripted([
			() => ({ code: 1, stderr: "provider blip" }),
			() => ({ code: 1, stderr: "provider blip" }),
			(opts) => {
				writeResult(opts, [{ timestamp: "2026-05-02 10:00", content: "chunk fully observed" }]);
				return { code: 0 };
			},
		]);

		await drive(dispatchObserver(fakePi(), runtime, fakeCtx(), slice));

		// Two failures + one success. On HEAD 03326a1 this is 1 spawn and 0 commits: the chunk
		// is lost forever, which is exactly the bug.
		expect(h.calls).toHaveLength(3);
		expect(appendEntry).toHaveBeenCalledTimes(1);

		const [customType, data] = appendEntry.mock.calls[0] as [string, { coversUpToId: string; observations: { content: string }[] }];
		expect(customType).toBe(OM_OBSERVATIONS_RECORDED);
		expect(data.coversUpToId).toBe(slice.coversUpToId);
		expect(data.observations.map((o) => o.content)).toEqual(["chunk fully observed"]);

		// Same runId and same captured slice on every attempt: identical chunk text, and the
		// same result-file path (so cost accumulates under one run instead of leaking per retry).
		const prompts = h.calls.map((call) => readFileSync(promptPathOf(call), "utf-8"));
		expect(new Set(prompts).size).toBe(1);
		expect(new Set(h.calls.map((call) => String(call.env.OM_RESULT_PATH))).size).toBe(1);
		expect(new Set(h.calls.map((call) => call.argv)).size).toBe(1);
		expect(prompts[0]).toContain("alpha chunk text one");
		expect(prompts[0]).toContain("gamma chunk text three");

		expect(runtime.lastWorkerError).toBeUndefined();
		expect(runtime.observersInFlight.size).toBe(0);
	});

	it("stops at the attempt budget and surfaces the loss with the chunk id", async () => {
		scripted([
			() => ({ code: 1, stderr: "boom" }),
			() => ({ code: 1, stderr: "boom" }),
			() => ({ code: 1, stderr: "boom" }),
		]);

		await drive(dispatchObserver(fakePi(), runtime, fakeCtx(), slice));

		expect(h.calls).toHaveLength(OBSERVER_MAX_ATTEMPTS);
		expect(h.calls).toHaveLength(3);
		expect(appendEntry).not.toHaveBeenCalled();
		expect(runtime.lastWorkerError).toContain(slice.coversUpToId!);
		expect(runtime.lastWorkerError).toContain("3 attempts");
	});

	it("never retries a deliberate abort", async () => {
		// Never assert INSIDE a scripted spawn: a throw there is caught as worker failure and
		// would masquerade as a retry. Observe instead, assert after.
		const slotsAtSpawn: number[] = [];
		scripted([
			() => {
				// /om off (or session_shutdown) aborts the in-flight controller.
				const inFlight = [...runtime.observersInFlight.values()];
				slotsAtSpawn.push(inFlight.length);
				inFlight[0].controller.abort();
				return { code: 1, stderr: "terminated" };
			},
			(opts) => {
				writeResult(opts, [{ timestamp: "2026-05-02 10:00", content: "must never be committed" }]);
				return { code: 0 };
			},
		]);

		await drive(dispatchObserver(fakePi(), runtime, fakeCtx(), slice));

		expect(slotsAtSpawn).toEqual([1]);
		expect(h.calls).toHaveLength(1);
		expect(appendEntry).not.toHaveBeenCalled();
		expect(runtime.lastWorkerError).toContain("aborted");
	});

	it("treats a clean exit with zero observations as success, not a failure to retry", async () => {
		scripted([
			(opts) => {
				writeResult(opts, []);
				return { code: 0 };
			},
			(opts) => {
				writeResult(opts, [{ timestamp: "2026-05-02 10:00", content: "unexpected retry" }]);
				return { code: 0 };
			},
		]);

		await drive(dispatchObserver(fakePi(), runtime, fakeCtx(), slice));

		expect(h.calls).toHaveLength(1);
		expect(appendEntry).not.toHaveBeenCalled();
		expect(runtime.lastWorkerError).toBeUndefined();
	});

	it("unlinks a previous attempt's partial result file before retrying", async () => {
		// The worker extension flushes incrementally, so attempt 1 leaves a VALID file holding
		// PARTIAL observations when it dies. Attempt 2 exits 0 without loading the extension:
		// if the stale file survived, it would be read and committed as full chunk coverage.
		const filePresentAtSpawn: boolean[] = [];
		const observed: ScriptStep = (opts) => {
			filePresentAtSpawn.push(existsSync(String(opts.env.OM_RESULT_PATH)));
			return { code: 0 };
		};
		scripted([
			(opts) => {
				filePresentAtSpawn.push(existsSync(String(opts.env.OM_RESULT_PATH)));
				writeResult(opts, [{ timestamp: "2026-05-02 10:00", content: "STALE partial data" }]);
				return { code: 1, stderr: "died after flushing" };
			},
			observed,
			observed,
		]);

		await drive(dispatchObserver(fakePi(), runtime, fakeCtx(), slice));

		// Attempt 1 owns the file; attempts 2 and 3 must start with it gone.
		expect(filePresentAtSpawn).toEqual([false, false, false]);
		// With no result file, attempts 2 and 3 cannot read one — so nothing is ever committed
		// and the budget is exhausted. Without the unlink, attempt 2 would read attempt 1's
		// partial file (a clean exit 0) and commit "STALE partial data" as full coverage.
		expect(h.calls).toHaveLength(3);
		expect(appendEntry).not.toHaveBeenCalled();
		expect(runtime.lastWorkerError).toContain(slice.coversUpToId!);
	});

	it("does not retry an attempt that ran past the elapsed ceiling (a hang is not a blip)", async () => {
		// A hung worker already burns the full WORKER_TIMEOUT_MS; multiplying that by the attempt
		// budget would block compaction for an hour. Elapsed time, not the stderr text, decides.
		expect(OBSERVER_RETRY_MAX_ELAPSED_MS).toBeLessThan(WORKER_TIMEOUT_MS);

		scripted([
			() => {
				vi.setSystemTime(Date.now() + OBSERVER_RETRY_MAX_ELAPSED_MS + 1);
				return { code: 1, stderr: "worker timed out" };
			},
			(opts) => {
				writeResult(opts, [{ timestamp: "2026-05-02 10:00", content: "must never be committed" }]);
				return { code: 0 };
			},
		]);

		await drive(dispatchObserver(fakePi(), runtime, fakeCtx(), slice));

		expect(h.calls).toHaveLength(1);
		expect(appendEntry).not.toHaveBeenCalled();
		expect(runtime.lastWorkerError).toContain(slice.coversUpToId!);
		expect(runtime.lastWorkerError).toContain("not retried");
	});

	it("keeps the concurrency slot for the whole retry", async () => {
		const slotsSeen: number[] = [];
		scripted([
			() => {
				slotsSeen.push(runtime.observersInFlight.size);
				return { code: 1, stderr: "boom" };
			},
			(opts) => {
				slotsSeen.push(runtime.observersInFlight.size);
				writeResult(opts, [{ timestamp: "2026-05-02 10:00", content: "second attempt" }]);
				return { code: 0 };
			},
		]);

		await drive(dispatchObserver(fakePi(), runtime, fakeCtx(), slice));

		expect(slotsSeen).toEqual([1, 1]);
		expect(appendEntry).toHaveBeenCalledTimes(1);
		expect(runtime.observersInFlight.size).toBe(0);
	});

	it("uses the same result-file path the worker env advertises", () => {
		expect(runResultPath(root, "obs-x")).toBe(String(join(root, ".runs", "obs-x.result.json")));
	});
});
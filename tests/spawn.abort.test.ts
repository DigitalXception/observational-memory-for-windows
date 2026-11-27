/**
 * Abort/exit/timeout behaviour of spawnWorker, exercised against a fake ChildProcess.
 *
 * The fake mirrors the Node behaviour that broke the original escalation logic: `killed` flips
 * to true as soon as a signal is SENT, not when the child exits. Measured on real spawns:
 * immediately after SIGTERM `killed === true` while `exitCode === null`. So a SIGKILL guarded by
 * `!proc.killed` can never fire — the escalation was dead code on every platform.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type FakeProc = EventEmitter & {
	killed: boolean;
	exitCode: number | null;
	signalCode: NodeJS.Signals | null;
	pid: number;
	kills: NodeJS.Signals[];
	kill: (signal?: NodeJS.Signals) => boolean;
	stderr: EventEmitter;
};

const h = vi.hoisted(() => ({ spawns: [] as unknown[] }));

vi.mock("node:child_process", async () => {
	const { EventEmitter: Emitter } = await import("node:events");
	class FakeChildProcess extends Emitter {
		killed = false;
		exitCode: number | null = null;
		signalCode: NodeJS.Signals | null = null;
		pid = 4242;
		kills: NodeJS.Signals[] = [];
		stderr = new Emitter();
		kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
			this.kills.push(signal);
			// Measured Node semantics: `killed` only means "a signal was sent".
			this.killed = true;
			return true;
		}
	}
	return {
		spawn: () => {
			const proc = new FakeChildProcess();
			h.spawns.push(proc);
			return proc;
		},
	};
});

import { spawnWorker, WORKER_TIMEOUT_MS } from "../src/spawn/launch.js";

function lastProc(): FakeProc {
	return h.spawns[h.spawns.length - 1] as FakeProc;
}

let cwd: string;

beforeEach(() => {
	h.spawns.length = 0;
	cwd = mkdtempSync(join(tmpdir(), "om-spawn-abort-"));
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	rmSync(cwd, { recursive: true, force: true });
});

function launch(signal?: AbortSignal): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
	return spawnWorker({ argv: ["pi", "-p", "go"], cwd, env: {}, signal });
}

/**
 * Counts how many times the caller observes the promise settle. Promise resolution is itself
 * idempotent, so the interesting assertion is the companion one: the FIRST resolution wins and a
 * later `close` must not overwrite the `error` result.
 */
function track(p: Promise<unknown>): { count: number; value: unknown } {
	const state: { count: number; value: unknown } = { count: 0, value: undefined };
	void p.then((value) => {
		state.count += 1;
		state.value = value;
	});
	return state;
}

describe("spawnWorker abort escalation (H5a)", () => {
	it("sends SIGTERM immediately on abort", async () => {
		const controller = new AbortController();
		void launch(controller.signal);
		const proc = lastProc();

		controller.abort();

		expect(proc.kills).toEqual(["SIGTERM"]);
	});

	it("escalates to SIGKILL after 3s when the child never exits", async () => {
		const controller = new AbortController();
		void launch(controller.signal);
		const proc = lastProc();

		controller.abort();
		expect(proc.kills).toEqual(["SIGTERM"]);

		vi.advanceTimersByTime(2999);
		expect(proc.kills).toEqual(["SIGTERM"]);

		vi.advanceTimersByTime(1);
		// Fails on HEAD 03326a1: the old guard was `!proc.killed`, which is already false-y here
		// because `killed` is true the moment SIGTERM is sent.
		expect(proc.kills).toEqual(["SIGTERM", "SIGKILL"]);
	});

	it("does not escalate once the child has closed", async () => {
		const controller = new AbortController();
		const p = launch(controller.signal);
		const proc = lastProc();

		controller.abort();
		proc.emit("close", 0, "SIGTERM");
		const exit = await p;
		expect(exit.signal).toBe("SIGTERM");

		vi.advanceTimersByTime(3000);
		expect(proc.kills).toEqual(["SIGTERM"]);
	});

	it("resolves only once when both error and close fire on a failed spawn", async () => {
		const p = launch();
		const proc = lastProc();
		const tracked = track(p);

		// Observed on Windows for a failed spawn (code -4058): "error" fires, then "close".
		proc.emit("error", new Error("spawn pi ENOENT"));
		proc.emit("close", -4058, null);

		await p;
		expect(tracked.count).toBe(1);
		// The error path wins; the trailing close must not overwrite it.
		expect(tracked.value).toMatchObject({ code: 1, signal: null });
		expect((tracked.value as { stderr: string }).stderr).toBe("spawn error");
	});
});

describe("spawnWorker wall-clock timeout (FIX 2)", () => {
	it("resolves with a non-zero exit and a timeout message when the child hangs", async () => {
		const p = launch();
		const proc = lastProc();
		const tracked = track(p);

		vi.advanceTimersByTime(WORKER_TIMEOUT_MS - 1);
		expect(tracked.count).toBe(0);
		expect(proc.kills).toEqual([]);

		vi.advanceTimersByTime(1);
		const exit = await p;

		// Non-zero is load-bearing: the consolidator tombstones its whole batch on code 0, so a
		// fake clean exit would destroy observations. Non-zero preserves + retries the batch.
		expect(exit.code).not.toBe(0);
		expect(exit.code).toBe(1);
		expect(exit.signal).toBeNull();
		expect(exit.stderr).toContain("timed out");
		expect(exit.stderr).toContain(String(WORKER_TIMEOUT_MS));
		// Timeout reuses the SIGTERM path so H5a escalation still applies to a hung child.
		expect(proc.kills).toEqual(["SIGTERM"]);
		expect(tracked.count).toBe(1);
	});

	it("defaults the timeout to 20 minutes", () => {
		expect(WORKER_TIMEOUT_MS).toBe(20 * 60 * 1000);
	});

	it("clears the timeout timer on a normal exit", async () => {
		const p = launch();
		const proc = lastProc();
		const tracked = track(p);

		proc.emit("close", 0, null);
		const exit = await p;
		expect(exit.code).toBe(0);

		vi.advanceTimersByTime(WORKER_TIMEOUT_MS);
		expect(proc.kills).toEqual([]);
		expect(tracked.count).toBe(1);
	});
});
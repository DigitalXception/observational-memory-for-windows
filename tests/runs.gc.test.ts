/**
 * `.runs/` garbage collection.
 *
 * Every observer/consolidator run leaves `<runId>.prompt.md` (46-95KB now that the prompt is a
 * `@file`), `<runId>.result.json` and `<runId>.cost.json` behind — measured growth ~1.1MB/day.
 * `gcRuns` reclaims them by AGE ONLY at session start. It must never delete a live run's result
 * (a resumed session id can share the dir with a running worker), never recurse, never delete a
 * directory, and never abort the sweep because one file is locked (EPERM is routine on Windows).
 *
 * The unlink failure is injected through a partial mock of node:fs so the REAL implementation in
 * src/spawn/runs.ts runs.
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const state = vi.hoisted(() => ({ failUnlinkFor: null as string | null }));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		unlinkSync: (path: Parameters<typeof actual.unlinkSync>[0]) => {
			if (state.failUnlinkFor !== null && basename(String(path)) === state.failUnlinkFor) {
				const error = new Error("mocked EPERM") as NodeJS.ErrnoException;
				error.code = "EPERM";
				throw error;
			}
			return actual.unlinkSync(path);
		},
	};
});

const { gcRuns } = await import("../src/spawn/runs.js");

let root: string;
let runs: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "om-runs-gc-"));
	runs = join(root, ".runs");
	state.failUnlinkFor = null;
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** Write one run artifact and, when `ageMs` is given, backdate its mtime by that much. */
function writeRunFile(name: string, ageMs = 0): string {
	const path = join(runs, name);
	writeFileSync(path, `content of ${name}`, "utf-8");
	if (ageMs > 0) {
		const when = new Date(Date.now() - ageMs);
		utimesSync(path, when, when);
	}
	return path;
}

/** One run = prompt + result + cost, as the worker + orchestrator leave them behind. */
function writeRun(runId: string, ageMs = 0): string[] {
	return [
		writeRunFile(`${runId}.prompt.md`, ageMs),
		writeRunFile(`${runId}.result.json`, ageMs),
		writeRunFile(`${runId}.cost.json`, ageMs),
	];
}

describe("gcRuns", () => {
	it("deletes only stale run files, keeps fresh ones and every directory", () => {
		mkdirSync(runs, { recursive: true });

		const freshIds = ["obs-fresh-a", "obs-fresh-b"];
		const fresh = freshIds.flatMap((id) => writeRun(id, 0));
		writeRunFile("cons-fresh.prompt.md", 0); // consolidator run: no result.json by design
		writeRunFile("cons-fresh.cost.json", 0);
		fresh.push(join(runs, "cons-fresh.prompt.md"), join(runs, "cons-fresh.cost.json"));

		const stale = [...writeRun("obs-stale-a", 2 * DAY), ...writeRun("obs-stale-b", 48 * HOUR)];

		// A directory whose name matches the artifact pattern, and a nested stale file inside it.
		const bogusDir = join(runs, "obs-stale-c.result.json");
		mkdirSync(bogusDir);
		writeRunFile("obs-stale-c.prompt.md", 2 * DAY); // must be deleted (regular file)
		writeFileSync(join(bogusDir, "stale-nested.cost.json"), "nested", "utf-8");
		utimesSync(join(bogusDir, "stale-nested.cost.json"), new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));
		const plainDir = join(runs, "archive");
		mkdirSync(plainDir);

		const expectedDeletions = stale.length + 1; // + obs-stale-c.prompt.md
		expect(gcRuns(root, DAY)).toBe(expectedDeletions);

		for (const path of stale) expect(existsSync(path)).toBe(false);
		expect(existsSync(join(runs, "obs-stale-c.prompt.md"))).toBe(false);
		for (const path of fresh) expect(existsSync(path)).toBe(true);

		// Directories survive: never deleted, never recursed into.
		expect(existsSync(bogusDir)).toBe(true);
		expect(existsSync(join(bogusDir, "stale-nested.cost.json"))).toBe(true);
		expect(existsSync(plainDir)).toBe(true);

		// Exactly the fresh artifacts + the two directories are left.
		expect(readdirSync(runs).sort()).toEqual(
			[
				...fresh.map((path) => basename(path)),
				basename(bogusDir),
				basename(plainDir),
			].sort(),
		);
	});

	it("is idempotent: a second sweep deletes nothing", () => {
		mkdirSync(runs, { recursive: true });
		writeRun("obs-stale", 3 * DAY);
		writeRun("obs-fresh", 0);

		expect(gcRuns(root, DAY)).toBe(3);
		expect(gcRuns(root, DAY)).toBe(0);
	});

	it("keeps everything at a threshold that reaches nothing", () => {
		mkdirSync(runs, { recursive: true });
		const paths = [...writeRun("obs-a", 0), ...writeRun("obs-b", 2 * HOUR)];
		expect(gcRuns(root, DAY)).toBe(0);
		for (const path of paths) expect(existsSync(path)).toBe(true);
	});

	it("returns 0 when `.runs/` does not exist and does not throw", () => {
		expect(existsSync(runs)).toBe(false);
		expect(() => gcRuns(root, DAY)).not.toThrow();
		expect(gcRuns(root, DAY)).toBe(0);
		// The sweep must not create the directory it was asked to clean.
		expect(existsSync(runs)).toBe(false);
	});

	it("counts only successful deletions and does not abort when a file is locked", () => {
		mkdirSync(runs, { recursive: true });
		const first = writeRunFile("a-first.prompt.md", 2 * DAY);
		const locked = writeRunFile("b-locked.result.json", 2 * DAY);
		const last = writeRunFile("c-last.cost.json", 2 * DAY);

		state.failUnlinkFor = basename(locked);

		expect(() => gcRuns(root, DAY)).not.toThrow();
		expect(gcRuns(root, DAY)).toBe(0); // only the locked file is stale now; it still fails
		expect(existsSync(locked)).toBe(true);
		expect(existsSync(first)).toBe(false);
		expect(existsSync(last)).toBe(false);
	});

	it("deletes the rest of the sweep even when the very first file is locked", () => {
		mkdirSync(runs, { recursive: true });
		const stale = [...writeRun("obs-a", 2 * DAY), ...writeRun("obs-b", 2 * DAY)];
		state.failUnlinkFor = "obs-a.prompt.md";

		expect(gcRuns(root, DAY)).toBe(stale.length - 1);
		expect(existsSync(join(runs, "obs-a.prompt.md"))).toBe(true);
		for (const path of stale.filter((p) => !p.endsWith("obs-a.prompt.md"))) {
			expect(existsSync(path)).toBe(false);
		}
	});
});
/**
 * H7 regressions: `atomicWrite` must retry transient Windows rename locks, must not retry real
 * errors, and must never leave a `<name>.tmp-<pid>-<ts>` behind (those are NOT dotfiles, so the
 * consolidator's `ls`/`listFilesRecursive` would surface them to the model as memory files).
 *
 * The rename failure is injected through a partial mock of node:fs so the REAL implementation in
 * src/memory/paths.ts runs — including the shared copy that src/spawn/runs.ts now uses.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	renameCalls: 0,
	failTimes: 0,
	failCode: "EPERM",
	renameTargets: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		renameSync: (from: string, to: string) => {
			state.renameCalls += 1;
			state.renameTargets.push(to);
			if (state.failTimes > 0) {
				state.failTimes -= 1;
				const error = new Error(`mocked ${state.failCode}`) as NodeJS.ErrnoException;
				error.code = state.failCode;
				throw error;
			}
			actual.renameSync(from, to);
		},
	};
});

const { atomicWrite } = await import("../src/memory/paths.js");
const { writeObserverResult } = await import("../src/spawn/runs.js");

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "om-atomic-"));
	state.renameCalls = 0;
	state.failTimes = 0;
	state.failCode = "EPERM";
	state.renameTargets = [];
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function leftoverTemps(): string[] {
	return readdirSync(dir).filter((name) => name.includes(".tmp-"));
}

describe("atomicWrite", () => {
	it("writes through a single rename on the happy path and leaves no temp", () => {
		const path = join(dir, "auth.md");
		atomicWrite(path, "hello");
		expect(readFileSync(path, "utf-8")).toBe("hello");
		expect(state.renameCalls).toBe(1);
		expect(leftoverTemps()).toEqual([]);
	});

	it("retries EPERM and succeeds once the lock clears", () => {
		state.failTimes = 2; // fail twice, succeed on the 3rd attempt
		const path = join(dir, "auth.md");
		atomicWrite(path, "hello");
		expect(state.renameCalls).toBe(3);
		expect(readFileSync(path, "utf-8")).toBe("hello");
		expect(leftoverTemps()).toEqual([]);
	});

	it("retries EBUSY and EACCES too", () => {
		for (const code of ["EBUSY", "EACCES"]) {
			state.renameCalls = 0;
			state.failTimes = 1;
			state.failCode = code;
			atomicWrite(join(dir, `${code}.md`), "x");
			expect(state.renameCalls).toBe(2);
		}
	});

	it("gives up after 3 attempts on a persistent EPERM and removes the temp file", () => {
		state.failTimes = 99;
		const path = join(dir, "locked.md");
		expect(() => atomicWrite(path, "hello")).toThrow(/EPERM/);
		expect(state.renameCalls).toBe(3);
		expect(leftoverTemps()).toEqual([]);
		expect(readdirSync(dir)).toEqual([]);
	});

	it("does not retry a real error (ENOSPC) and still removes the temp file", () => {
		state.failTimes = 99;
		state.failCode = "ENOSPC";
		expect(() => atomicWrite(join(dir, "full.md"), "hello")).toThrow(/ENOSPC/);
		expect(state.renameCalls).toBe(1);
		expect(leftoverTemps()).toEqual([]);
	});

	it("is the single shared implementation: the spawn IPC writer uses it", () => {
		writeObserverResult(join(dir, "r.result.json"), { observations: [] });
		// A rename happened exactly once and the temp is gone: runs.ts routed through paths.ts.
		expect(state.renameCalls).toBe(1);
		expect(leftoverTemps()).toEqual([]);
		const source = readFileSync(join(process.cwd(), "src", "spawn", "runs.ts"), "utf-8");
		expect(source).not.toContain("export function atomicWrite");
		expect(source).not.toContain("renameSync");
		expect(source).toContain('from "../memory/paths.js"');
	});

	it("leaves an existing destination intact when the rename never succeeds", () => {
		const path = join(dir, "keep.md");
		writeFileSync(path, "original", "utf-8");
		state.failTimes = 99;
		expect(() => atomicWrite(path, "replacement")).toThrow(/EPERM/);
		expect(readFileSync(path, "utf-8")).toBe("original");
	});
});
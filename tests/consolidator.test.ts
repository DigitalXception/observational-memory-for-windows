import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { registerConsolidatorTools } from "../agent/consolidator/tools.js";
import { buildWorkerEnv } from "../src/spawn/launch.js";

describe("buildWorkerEnv(consolidator)", () => {
	it("sets role, run id, and the .memory sandbox root", () => {
		const env = buildWorkerEnv("consolidator", { memoryRoot: "/proj/.memory/sess-1", runId: "c1" });
		expect(env.OM_WORKER).toBe("consolidator");
		expect(env.OM_RUN_ID).toBe("c1");
		expect(env.OM_MEMORY_DIR).toBe("/proj/.memory/sess-1");
	});
});

describe("registerConsolidatorTools (scoped to .memory/)", () => {
	let cwd: string;
	let memoryRoot: string;
	let tools: Map<string, any>;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "om-cons-tools-"));
		memoryRoot = join(cwd, ".memory");
		tools = new Map();
		const fakePi = { registerTool: (def: any) => tools.set(def.name, def) } as any;
		registerConsolidatorTools(fakePi, memoryRoot);
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("registers the scoped tool belt (no terminal report tool)", () => {
		expect([...tools.keys()].sort()).toEqual(["edit", "grep", "ls", "read", "write"].sort());
	});

	it("write then read a topic file", async () => {
		const res = await tools.get("write").execute("1", { path: "auth.md", content: "---\nid: auth\n---\nbody" });
		expect(res.content[0].text).toContain("Wrote auth.md");
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("body");
		const read = await tools.get("read").execute("2", { path: "auth.md" });
		expect(read.content[0].text).toContain("body");
	});

	it("refuses to write or edit INDEX.md", async () => {
		const w = await tools.get("write").execute("1", { path: "INDEX.md", content: "x" });
		expect(w.content[0].text).toContain("generated automatically");
		expect(existsSync(join(memoryRoot, "INDEX.md"))).toBe(false);
	});

	it("rejects paths that escape .memory/", async () => {
		const r = await tools.get("write").execute("1", { path: "../escape.md", content: "x" });
		expect(r.content[0].text).toContain("escapes .memory/");
		expect(existsSync(join(cwd, "escape.md"))).toBe(false);
	});

	it("edit replaces an exact unique substring and rejects ambiguous matches", async () => {
		await tools.get("write").execute("1", { path: "t.md", content: "alpha beta alpha" });
		const ambiguous = await tools.get("edit").execute("2", { path: "t.md", oldText: "alpha", newText: "X" });
		expect(ambiguous.content[0].text).toContain("ambiguous");
		const ok = await tools.get("edit").execute("3", { path: "t.md", oldText: "beta", newText: "BETA" });
		expect(ok.content[0].text).toContain("Edited");
		expect(readFileSync(join(memoryRoot, "t.md"), "utf-8")).toBe("alpha BETA alpha");
	});

	it("ls and grep operate within .memory/", async () => {
		await tools.get("write").execute("1", { path: "auth.md", content: "uses JWT tokens" });
		await tools.get("write").execute("2", { path: "deploy.md", content: "uses fly.io" });
		const ls = await tools.get("ls").execute("3", {});
		expect(ls.content[0].text.split("\n").sort()).toEqual(["auth.md", "deploy.md"]);
		const grep = await tools.get("grep").execute("4", { pattern: "JWT" });
		expect(grep.content[0].text).toContain("auth.md:1");
	});

	it("edit matches LF oldText against a CRLF file and preserves CRLF", async () => {
		const crlf = "---\r\nid: auth\r\ntitle: Auth\r\n---\r\nline one\r\nline two\r\n";
		await tools.get("write").execute("1", { path: "crlf.md", content: crlf });
		const res = await tools.get("edit").execute("2", { path: "crlf.md", oldText: "line one", newText: "LINE ONE" });
		expect(res.content[0].text).toContain("Edited");
		const after = readFileSync(join(memoryRoot, "crlf.md"), "utf-8");
		expect(after).toContain("LINE ONE");
		expect(after).not.toMatch(/[^\r]\n/); // every newline is still CRLF
		expect(after.split("\r\n")).toHaveLength(crlf.split("\r\n").length);
	});

	it("edit that spans lines matches LF oldText in a CRLF file", async () => {
		await tools.get("write").execute("1", { path: "m.md", content: "a\r\nb\r\nc\r\n" });
		const res = await tools.get("edit").execute("2", { path: "m.md", oldText: "a\nb", newText: "x\ny\nz" });
		expect(res.content[0].text).toContain("Edited");
		expect(readFileSync(join(memoryRoot, "m.md"), "utf-8")).toBe("x\r\ny\r\nz\r\nc\r\n");
	});
});

/**
 * H2: the INDEX.md guard must run on the RESOLVED path. Guarding the raw argument with a
 * `/`-only regex let `.memory\INDEX.md`, `.memory\<sid>\INDEX.md` and `notes\..\INDEX.md`
 * clobber the orchestrator-owned INDEX.md on Windows.
 */
describe("registerConsolidatorTools (INDEX.md guard, session root)", () => {
	let cwd: string;
	let memoryRoot: string; // <cwd>/.memory/sess-1 — the real per-session root shape
	let tools: Map<string, any>;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "om-cons-index-"));
		memoryRoot = join(cwd, ".memory", "sess-1");
		mkdirSync(memoryRoot, { recursive: true }); // creates <cwd>/.memory/sess-1
		writeFileSync(join(memoryRoot, "INDEX.md"), "# orchestrator-owned\n", "utf-8");
		tools = new Map();
		const fakePi = { registerTool: (def: any) => tools.set(def.name, def) } as any;
		registerConsolidatorTools(fakePi, memoryRoot);
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("blocks every alias of the resolved INDEX.md", async () => {
		const paths = [
			"INDEX.md",
			".memory/INDEX.md",
			".memory\\INDEX.md",
			".memory\\sess-1\\INDEX.md",
			".memory/sess-1/INDEX.md",
			"sess-1/INDEX.md",
			"notes\\..\\INDEX.md",
			"notes/../INDEX.md",
			"index.md",
			"INDEX.MD",
		];
		for (const path of paths) {
			const w = await tools.get("write").execute("1", { path, content: "CLOBBERED" });
			expect(w.content[0].text, `write should block ${path}`).toContain("generated automatically");
		}
		expect(readFileSync(join(memoryRoot, "INDEX.md"), "utf-8")).toBe("# orchestrator-owned\n");
	});

	it("blocks edit of every alias and never touches the file", async () => {
		for (const path of [".memory\\INDEX.md", ".memory\\sess-1\\INDEX.md", "notes\\..\\INDEX.md"]) {
			const res = await tools.get("edit").execute("1", { path, oldText: "orchestrator-owned", newText: "CLOBBERED" });
			expect(res.content[0].text, `edit should block ${path}`).toContain("generated automatically");
		}
		expect(readFileSync(join(memoryRoot, "INDEX.md"), "utf-8")).toBe("# orchestrator-owned\n");
	});

	it("still writes legitimate topics, including the normalized aliases", async () => {
		for (const path of ["auth.md", ".memory\\sess-1\\auth.md", ".memory/sess-1/auth.md", "notes\\sub\\deep.md"]) {
			const res = await tools.get("write").execute("1", { path, content: "---\nid: x\n---\nbody" });
			expect(res.content[0].text, `write should succeed for ${path}`).toContain("Wrote");
		}
		expect(existsSync(join(memoryRoot, "auth.md"))).toBe(true);
		expect(existsSync(join(memoryRoot, "notes", "sub", "deep.md"))).toBe(true);
		expect(readdirSync(memoryRoot).sort()).toEqual(["INDEX.md", "auth.md", "notes"]);
		const edit = await tools.get("edit").execute("2", { path: ".memory\\sess-1\\auth.md", oldText: "body", newText: "BODY" });
		expect(edit.content[0].text).toContain("Edited");
		expect(readFileSync(join(memoryRoot, "auth.md"), "utf-8")).toContain("BODY");
	});
});

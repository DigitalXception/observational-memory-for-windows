import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderIndexFile, renderMemoryMap } from "../src/memory/index-render.js";
import { atomicWrite, capJourney, listTopics, parseFrontMatter, readJourney, resolveWithinMemory } from "../src/memory/paths.js";
import { estimateStringTokens } from "../src/tokens.js";

let cwd: string;
let root: string; // the per-session memory root: <cwd>/.memory/<sessionId>

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "om-mem-"));
	root = join(cwd, ".memory", "sess-1");
});

afterEach(() => {
	rmSync(cwd, { recursive: true, force: true });
});

function writeTopic(filename: string, content: string): void {
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, filename), content, "utf-8");
}

describe("resolveWithinMemory", () => {
	it("resolves paths inside .memory/", () => {
		expect(resolveWithinMemory(root, "auth.md")).toBe(join(root, "auth.md"));
		expect(resolveWithinMemory(root, ".memory/auth.md")).toBe(join(root, ".memory", "auth.md"));
	});

	it("rejects paths that escape the sandbox", () => {
		expect(resolveWithinMemory(root, "../secret.txt")).toBeUndefined();
		expect(resolveWithinMemory(root, "../../etc/passwd")).toBeUndefined();
	});
});

describe("parseFrontMatter", () => {
	it("parses flat key: value front-matter and returns the body", () => {
		const { front, body } = parseFrontMatter(
			"---\nid: auth\ntitle: Authentication\nsummary: JWT + sessions\nupdated: 2026-06-25 14:00\n---\nBody text here.\n",
		);
		expect(front).toEqual({ id: "auth", title: "Authentication", summary: "JWT + sessions", updated: "2026-06-25 14:00" });
		expect(body).toBe("Body text here.\n");
	});

	it("returns the parsed fields and body for CRLF front-matter", () => {
		const { front, body } = parseFrontMatter(
			"---\r\nid: auth\r\ntitle: Authentication\r\nsummary: JWT + sessions\r\n---\r\nBody text.\r\n",
		);
		expect(front).toEqual({ id: "auth", title: "Authentication", summary: "JWT + sessions" });
		expect(body).toBe("Body text.\r\n");
	});

	it("strips surrounding quotes", () => {
		const { front } = parseFrontMatter('---\nsummary: "quoted, with comma"\n---\nx');
		expect(front.summary).toBe("quoted, with comma");
	});

	it("returns empty front-matter when absent", () => {
		const { front, body } = parseFrontMatter("no front matter");
		expect(front).toEqual({});
		expect(body).toBe("no front matter");
	});
});

describe("listTopics", () => {
	it("returns parsed topics excluding INDEX.md and JOURNEY.md, sorted by filename", () => {
		writeTopic("INDEX.md", "# Memory index");
		writeTopic("JOURNEY.md", "## 2026-05-01\nStarted the project.");
		writeTopic("zebra.md", "---\nid: zebra\ntitle: Zebra\nsummary: z\n---\nbody");
		writeTopic("auth.md", "---\nid: auth\ntitle: Auth\nsummary: a\n---\nbody");
		const topics = listTopics(root);
		expect(topics.map((t) => t.filename)).toEqual(["auth.md", "zebra.md"]);
		// Always POSIX, on every host: this string is rendered into INDEX.md and compaction blocks.
		expect(topics[0]).toMatchObject({ id: "auth", title: "Auth", summary: "a", path: ".memory/sess-1/auth.md" });
	});

	it("excludes reserved filenames case-insensitively", () => {
		writeTopic("auth.md", "---\nid: auth\ntitle: Auth\nsummary: a\n---\nbody");
		writeTopic("Index.md", "# Memory index");
		writeTopic("index.MD", "# Memory index");
		writeTopic("journey.md", "## 2026-05-01\nStarted the project.");
		writeTopic("Journey.MD", "## 2026-05-02\nMore.");
		const topics = listTopics(root);
		expect(topics.map((t) => t.filename)).toEqual(["auth.md"]);
	});

	it("never emits a backslash in topic paths on any host", () => {
		writeTopic("auth.md", "---\nid: auth\ntitle: Auth\n---\nbody");
		const [topic] = listTopics(root);
		expect(topic.path).not.toContain("\\");
		expect(topic.path).toBe(".memory/sess-1/auth.md");
	});

	it("returns [] when the session memory root does not exist", () => {
		expect(listTopics(root)).toEqual([]);
	});
});

describe("readJourney", () => {
	it("returns undefined when JOURNEY.md is absent", () => {
		expect(readJourney(root)).toBeUndefined();
	});

	it("returns the trimmed body when present", () => {
		writeTopic("JOURNEY.md", "\n## 2026-05-01\nStarted the project.\n\n");
		expect(readJourney(root)).toBe("## 2026-05-01\nStarted the project.");
	});

	it("returns undefined when JOURNEY.md is effectively empty", () => {
		writeTopic("JOURNEY.md", "   \n\n");
		expect(readJourney(root)).toBeUndefined();
	});
});

describe("capJourney", () => {
	const PREAMBLE = "# Project journey\n\nStarted from an audit of the simulation layer.";
	const MARKER_RE = /^_Earlier journey condensed: /gm;

	function journeyFile(): string {
		return join(root, "JOURNEY.md");
	}

	function segment(date: string, chars: number): string {
		return `## ${date}\n\n${"x".repeat(chars)}`;
	}

	function writeJourney(body: string): void {
		writeTopic("JOURNEY.md", body);
	}

	it("caps an over-budget journey by dropping the oldest segment", () => {
		const oldest = segment("2026-11-24", 3000);
		const middle = segment("2026-11-25", 1500);
		const newest = segment("2026-11-26", 500);
		writeJourney(`${PREAMBLE}\n\n${oldest}\n\n${middle}\n\n${newest}\n`);
		const before = readFileSync(journeyFile(), "utf-8");
		expect(estimateStringTokens(before.trim())).toBeGreaterThan(1000);

		expect(capJourney(root, 1000)).toBe(true);

		const after = readFileSync(journeyFile(), "utf-8");
		expect(estimateStringTokens(after.trim())).toBeLessThanOrEqual(1000);
		// The newest segment is byte-identical and the preamble (with its origin paragraph) survives.
		expect(after.endsWith(`${newest}\n`)).toBe(true);
		expect(after.startsWith("# Project journey")).toBe(true);
		expect(after).toContain("Started from an audit");
		// Exactly one marker line, and the oldest dated segment is gone.
		expect(after.match(MARKER_RE)).toHaveLength(1);
		expect(after).not.toContain("## 2026-11-24");
		expect(after).toContain("_Earlier journey condensed: 1 segment(s) before ## 2026-11-25");
	});

	it("is idempotent: a second call is a false no-op with byte-identical output", () => {
		writeJourney(`${PREAMBLE}\n\n${segment("2026-11-24", 3000)}\n\n${segment("2026-11-25", 2000)}\n`);
		expect(capJourney(root, 1000)).toBe(true);
		const once = readFileSync(journeyFile(), "utf-8");
		expect(capJourney(root, 1000)).toBe(false);
		expect(readFileSync(journeyFile(), "utf-8")).toBe(once);
	});

	it("carries the omitted count forward instead of stacking markers", () => {
		writeJourney(
			`${PREAMBLE}\n\n${segment("2026-11-23", 2000)}\n\n${segment("2026-11-24", 2000)}\n\n${segment("2026-11-25", 2000)}\n\n${segment("2026-11-26", 200)}\n`,
		);
		expect(capJourney(root, 1200)).toBe(true);
		const first = readFileSync(journeyFile(), "utf-8");
		expect(first.match(MARKER_RE)).toHaveLength(1);
		// Growing one more over-budget segment forces a second cap over the first.
		const grown = `${first.trimEnd()}\n\n${segment("2026-11-27", 4000)}\n`;
		writeJourney(grown);
		expect(capJourney(root, 1200)).toBe(true);
		const second = readFileSync(journeyFile(), "utf-8");
		expect(second.match(MARKER_RE)).toHaveLength(1);
		const count = Number(/^_Earlier journey condensed: (\d+) segment\(s\)/m.exec(second)?.[1]);
		expect(count).toBeGreaterThan(1);
	});

	it("never drops the only (newest) segment even when it alone is over budget", () => {
		const only = segment("2026-11-26", 5000);
		writeJourney(`${PREAMBLE}\n\n${only}\n`);
		const before = readFileSync(journeyFile(), "utf-8");
		expect(estimateStringTokens(before.trim())).toBeGreaterThan(1000);
		expect(capJourney(root, 1000)).toBe(false);
		expect(readFileSync(journeyFile(), "utf-8")).toBe(before);
	});

	it("leaves a headingless prose blob untouched", () => {
		const blob = `# Project journey\n\n${"y".repeat(8000)}\n`;
		writeJourney(blob);
		const before = readFileSync(journeyFile(), "utf-8");
		expect(capJourney(root, 1000)).toBe(false);
		expect(readFileSync(journeyFile(), "utf-8")).toBe(before);
	});

	it("does not write when already under budget", () => {
		writeJourney(`${PREAMBLE}\n\n${segment("2026-11-25", 100)}\n\n${segment("2026-11-26", 100)}\n`);
		const before = readFileSync(journeyFile(), "utf-8");
		expect(capJourney(root, 1000)).toBe(false);
		expect(readFileSync(journeyFile(), "utf-8")).toBe(before);
		expect(before.match(MARKER_RE)).toBeNull();
	});

	it("rejects a non-positive or non-integer target", () => {
		writeJourney(`${PREAMBLE}\n\n${segment("2026-11-24", 3000)}\n\n${segment("2026-11-25", 3000)}\n`);
		const before = readFileSync(journeyFile(), "utf-8");
		for (const target of [0, -1000, 1.5, Number.NaN]) {
			expect(capJourney(root, target)).toBe(false);
		}
		expect(readFileSync(journeyFile(), "utf-8")).toBe(before);
	});

	it("returns false when JOURNEY.md is absent", () => {
		expect(capJourney(root, 1000)).toBe(false);
	});
});

describe("renderIndexFile / renderMemoryMap", () => {
	it("renders an empty index placeholder", () => {
		expect(renderIndexFile([])).toContain("_No topics yet._");
		expect(renderMemoryMap([])).toBeUndefined();
	});

	it("renders topics into the index file and the compaction map", () => {
		writeTopic("auth.md", "---\nid: auth\ntitle: Auth\nsummary: JWT and sessions\nupdated: 2026-06-25 14:00\n---\nbody");
		const topics = listTopics(root);
		const index = renderIndexFile(topics);
		expect(index).toContain("## Auth");
		expect(index).toContain("`.memory/sess-1/auth.md`");
		expect(index).not.toContain("\\");
		expect(index).toContain("JWT and sessions");
		const map = renderMemoryMap(topics);
		expect(map).toContain("## Memory map");
		expect(map).toContain("`.memory/sess-1/auth.md` — JWT and sessions (updated 2026-06-25 14:00)");
	});

	it("renders a CRLF topic's front-matter instead of `(no summary)`", () => {
		writeTopic("crlf.md", "---\r\nid: crlf\r\ntitle: Crlf\r\nsummary: carriage returns\r\n---\r\nbody\r\n");
		const index = renderIndexFile(listTopics(root));
		expect(index).toContain("## Crlf");
		expect(index).toContain("carriage returns");
		expect(index).not.toContain("(no summary)");
	});
});

describe("atomicWrite", () => {
	it("writes content, creating parent dirs", () => {
		const path = join(cwd, ".memory", "deep", "file.md");
		atomicWrite(path, "hello");
		expect(readFileSync(path, "utf-8")).toBe("hello");
	});
});

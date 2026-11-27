/**
 * `.memory/` substrate (Phase B). The filesystem IS the long-term recall interface: the master
 * reads topic files with ordinary `ls`/`read`/`grep`. Topic files are NOT rolled back by `/tree`
 * (they track the repo, not the session branch).
 *
 * Layout under <project>/.memory/:
 *   INDEX.md            — orchestrator-owned; (re)rendered from topic front-matter
 *   <topic>.md          — consolidator-authored; YAML front-matter + current-state prose
 *   .runs/<id>.json     — transient worker IPC (not GC'd in v1)
 *
 * All writes are atomic (temp + rename) so a reader never sees a half-written file.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { estimateStringTokens } from "../tokens.js";

export const INDEX_FILENAME = "INDEX.md";
/**
 * The running, whole-project descriptive history. Consolidator-authored prose (no front-matter),
 * pushed into every compaction block for orientation. Like INDEX.md it is a special file, NOT a
 * topic file: it is excluded from `listTopics`/the memory map and read verbatim at compaction.
 */
export const JOURNEY_FILENAME = "JOURNEY.md";

/** The project-level `.memory/` base. Per-session roots live one level below it. */
export function memoryBaseDir(cwd: string): string {
	return join(cwd, ".memory");
}

/**
 * The per-session memory root: `.memory/<sessionId>/`. All durable long-term memory (INDEX,
 * topic files, JOURNEY) and transient `.runs/` IPC are scoped under here so two sessions in the
 * same project never share consolidator output. Keyed by the immutable session header id
 * (survives /name, /resume, /tree) — NOT the session filename or display name.
 */
export function sessionMemoryRoot(cwd: string, sessionId: string): string {
	return join(memoryBaseDir(cwd), sessionId);
}

export function indexPath(root: string): string {
	return join(root, INDEX_FILENAME);
}

export function journeyPath(root: string): string {
	return join(root, JOURNEY_FILENAME);
}

/** Read `.memory/JOURNEY.md` body, trimmed. Returns undefined when missing or effectively empty. */
export function readJourney(root: string): string | undefined {
	const path = journeyPath(root);
	if (!existsSync(path)) return undefined;
	try {
		const body = readFileSync(path, "utf-8").trim();
		return body.length > 0 ? body : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The deterministic condensation marker appended to the journey preamble. It records how many
 * OLDEST segments a previous cap removed, so the count survives across runs instead of restarting
 * at 1 (and so a second cap replaces it rather than stacking a second line).
 */
const JOURNEY_MARKER_RE = /^_Earlier journey condensed: (\d+) segment\(s\) before .*$/m;

/**
 * Enforce `journeyTargetTokens` on `.memory/JOURNEY.md` by DROPPING OLDEST SEGMENTS — never by
 * truncating what the consolidator reads.
 *
 * This distinction is the whole point. `agent/consolidator/prompt.ts` instructs the model to
 * "rewrite the whole file with the write tool", so the model regenerates JOURNEY.md from exactly
 * what the prompt showed it. Handing it a truncated tail (a `slice(-N)` read) would make it write
 * back only that tail and PERMANENTLY DELETE the older journey. Capping AFTER the model's write,
 * on disk, keeps every segment it was shown and removes only whole oldest segments.
 *
 * Structure: `# Project journey` + origin paragraph (the preamble) is never dropped; the
 * `## <date>` segments after it are oldest-first. The newest segment is never dropped either
 * (the `> 1` floor), so an over-budget single segment is left alone rather than emptied.
 * Returns true only when the file was actually rewritten, so a no-op run cannot stamp a marker
 * claiming a condensation that did not happen.
 */
export function capJourney(root: string, targetTokens: number): boolean {
	if (!Number.isInteger(targetTokens) || targetTokens <= 0) return false;
	const body = readJourney(root);
	if (!body) return false;
	if (estimateStringTokens(body) <= targetTokens) return false;

	// MULTILINE-anchored: only a real `## ` heading at the start of a line splits a segment. A
	// mid-line `## ` (prose, a URL fragment) must not become a segment boundary.
	const parts = body.split(/^(?=## )/m);
	const head = parts[0];
	const segments = parts.slice(1);
	// No headings at all: a prose blob. Slicing it anywhere mangles a sentence mid-word, so leave it.
	if (segments.length === 0) return false;

	// Parse any marker off the preamble (strip it: markers never stack).
	const headTrimmed = head.trimEnd();
	const existing = JOURNEY_MARKER_RE.exec(headTrimmed);
	const carried = existing ? Number(existing[1]) : 0;
	const preamble = (existing ? headTrimmed.replace(JOURNEY_MARKER_RE, "") : headTrimmed).trimEnd();

	const render = (kept: string[], omitted: number): string => {
		// `<firstKeptHeading>` is the `## <date>` line of the first segment that SURVIVES — the point
		// the omitted older history ran up to.
		const firstKeptHeading = (kept[0] ?? "").split("\n", 1)[0].trim();
		const marker =
			`_Earlier journey condensed: ${omitted + carried} segment(s) before ${firstKeptHeading} ` +
			`omitted to hold the ~${targetTokens}-token budget. Topic files hold the details._`;
		return `${[preamble, marker, ...kept.map((segment) => segment.trimEnd())].join("\n\n")}\n`;
	};

	let kept = segments.slice();
	let dropped = 0;
	let candidate = render(kept, dropped);
	while (estimateStringTokens(candidate) > targetTokens && kept.length > 1) {
		kept.shift();
		dropped += 1;
		candidate = render(kept, dropped);
	}
	if (dropped === 0) return false;
	if (kept.length === 0) return false; // belt-and-braces: never write a preamble-only journey
	atomicWrite(journeyPath(root), candidate);
	return true;
}

/**
 * Transient failures worth retrying. On Windows `renameSync` over a destination another process
 * (or an antivirus scanner) holds open throws EPERM; the lock is usually gone within a few ms.
 * Anything else (ENOSPC, ENOENT, EXDEV, ...) is a real error and must NOT be retried.
 */
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_MAX_ATTEMPTS = 3;

/** Synchronous sleep; `Atomics.wait` is the only blocking sleep available on a sync path. */
function sleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Atomic write (temp + rename). Creates parent dirs as needed.
 *
 * The temp file is deliberately NOT a dotfile, so a leaked one would be surfaced to the model as
 * if it were a memory topic — `listFilesRecursive` in the consolidator's tool belt only skips
 * dot-prefixed names. Hence the `finally` cleanup: a failed write must leave no
 * `<name>.tmp-<pid>-<ts>` behind.
 */
export function atomicWrite(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		writeFileSync(tmp, content, "utf-8");
		for (let attempt = 1; ; attempt++) {
			try {
				renameSync(tmp, path);
				return;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (!code || !RENAME_RETRY_CODES.has(code) || attempt >= RENAME_MAX_ATTEMPTS) throw error;
				sleepMs(10 * attempt);
			}
		}
	} finally {
		try {
			unlinkSync(tmp);
		} catch {
			// Already renamed onto the destination (the success path) or never created.
		}
	}
}

/**
 * Resolve a (possibly relative) path and confirm it stays inside `.memory/`. Returns the
 * absolute path, or undefined if it escapes the sandbox. The consolidator's scoped tools use
 * this to reject any path outside `.memory/` (design risk 6).
 */
export function resolveWithinMemory(root: string, requestedPath: string): string | undefined {
	const base = resolve(root);
	const abs = resolve(base, requestedPath);
	const rel = relative(base, abs);
	if (rel === "" || rel === ".") return abs; // the session memory root itself
	if (rel.startsWith("..") || resolve(base, rel) !== abs) return undefined;
	return abs;
}

export type TopicFrontMatter = {
	id?: string;
	title?: string;
	summary?: string;
	updated?: string;
};

export type Topic = TopicFrontMatter & {
	/** Path relative to the project root, e.g. ".memory/auth.md". */
	path: string;
	/** Bare filename, e.g. "auth.md". */
	filename: string;
};

/**
 * `\r?\n` tolerant: a CRLF topic file (git `core.autocrlf=true` re-checkout, a Windows editor)
 * would otherwise parse as NO front-matter, and every topic would silently render `(no summary)`.
 * The per-line `.trim()` below makes the CR of a split CRLF line harmless.
 */
const FRONT_MATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/**
 * Parse leading YAML-ish front-matter. Intentionally tiny (no YAML dep): supports the flat
 * `key: value` fields the consolidator authors (id, title, summary, updated). Returns the
 * parsed fields plus the body after the front-matter block.
 */
export function parseFrontMatter(content: string): { front: TopicFrontMatter; body: string } {
	const match = FRONT_MATTER_RE.exec(content);
	if (!match) return { front: {}, body: content };
	const front: TopicFrontMatter = {};
	for (const line of match[1].split("\n")) {
		const idx = line.indexOf(":");
		if (idx < 0) continue;
		const key = line.slice(0, idx).trim();
		let value = line.slice(idx + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		if (key === "id" || key === "title" || key === "summary" || key === "updated") {
			front[key] = value;
		}
	}
	return { front, body: content.slice(match[0].length) };
}

/**
 * Reserved, non-topic filenames. Compared case-insensitively: they are reserved BY DESIGN, so
 * `Index.md`/`journey.md` must not become a "topic" (and then be re-listed as durable memory).
 */
const RESERVED_FILENAMES = new Set([INDEX_FILENAME.toLowerCase(), JOURNEY_FILENAME.toLowerCase()]);

/**
 * List parsed topic files (every `*.md` except INDEX.md/JOURNEY.md) under a session memory
 * root, sorted by filename. Each topic's `path` is rendered relative to the project cwd (e.g.
 * `.memory/<sessionId>/auth.md`) so the master can `read`/`grep` it directly from the map.
 *
 * The path is force-normalized to POSIX separators: it is rendered into INDEX.md and into every
 * compaction block, where `.memory\<sid>\auth.md` is noise the model cannot copy verbatim.
 */
export function listTopics(root: string): Topic[] {
	if (!existsSync(root)) return [];
	const cwd = resolve(root, "..", "..");
	const topics: Topic[] = [];
	for (const filename of readdirSync(root)) {
		if (!filename.endsWith(".md") || RESERVED_FILENAMES.has(filename.toLowerCase())) continue;
		let content: string;
		try {
			content = readFileSync(join(root, filename), "utf-8");
		} catch {
			continue;
		}
		const { front } = parseFrontMatter(content);
		const topicPath = relative(cwd, join(root, filename)).replace(/\\/g, "/");
		topics.push({ ...front, path: topicPath, filename });
	}
	topics.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
	return topics;
}

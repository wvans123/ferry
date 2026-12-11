// Memory that lasts across conversations, kept on this computer (like Claude Code's auto memory).
//
//   <FERRY_HOME>/memory/user/                    follows you into every project (your preferences, your corrections)
//   <FERRY_HOME>/memory/projects/<name>-<hash>/  one folder per project folder (decisions, conventions, where things are)
//
// Each folder has MEMORY.md, an index with one line per memory (newest first), and one Markdown file per memory,
// which starts with a small header (`updated: 2026-11-06`, optional `type` and `tags`).
// Only the two indexes go into the system prompt; the model reads a memory when its line looks relevant,
// or uses `action: "search"` to search across tags and full bodies (even past the 200-line index limit).
// The model writes memories with the `memory` tool, which can touch nothing outside these folders.
import { unwrap } from "./text.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { FERRY_HOME } from "./config.mjs";

export const MEMORY_ROOT = join(FERRY_HOME, "memory");
export const MEMORY_TYPES = ["user", "feedback", "project", "reference"];
const INDEX = "MEMORY.md";
const INDEX_MAX_LINES = 200; // like Claude Code: only the start of a long index is loaded
const INDEX_MAX_BYTES = 16 * 1024;
const MEMORY_MAX_BYTES = 16 * 1024;

export function projectDir(cwd) {
	const name = basename(cwd).replace(/[^\w.-]+/g, "_").slice(0, 40) || "root";
	const hash = createHash("sha256").update(cwd.toLowerCase()).digest("hex").slice(0, 8);
	return join(MEMORY_ROOT, "projects", `${name}-${hash}`);
}

export function scopeDir(scope, cwd) {
	return scope === "user" ? join(MEMORY_ROOT, "user") : projectDir(cwd);
}

const slug = (s) => String(s ?? "").trim().toLowerCase().replace(/\.md$/, "").replace(/[^\p{L}\p{N}_-]+/gu, "-")
	.replace(/^-+|-+$/g, "").slice(0, 60);

function readIndex(dir) {
	try {
		return readFileSync(join(dir, INDEX), "utf8");
	} catch {
		return "";
	}
}

/** The index as the model sees it: at most 200 lines and 16 KB, newest first. */
export function loadIndex(dir) {
	let text = readIndex(dir).trim();
	if (!text) return "";
	const lines = text.split(/\r?\n/);
	const cut = "the oldest memories are not shown";
	if (lines.length > INDEX_MAX_LINES) text = `${lines.slice(0, INDEX_MAX_LINES).join("\n")}\n(index cut at ${INDEX_MAX_LINES} lines: ${cut})`;
	if (Buffer.byteLength(text) > INDEX_MAX_BYTES) text = `${text.slice(0, INDEX_MAX_BYTES)}\n(index cut at 16 KB: ${cut})`;
	return text;
}

/** A note for the model when an index is past 80% of what is loaded; "" otherwise. */
export function indexFullNote(dir) {
	const text = readIndex(dir).trim();
	const lines = text ? text.split(/\r?\n/).length : 0;
	if (lines < INDEX_MAX_LINES * 0.8 && Buffer.byteLength(text) < INDEX_MAX_BYTES * 0.8) return "";
	return `\n(This index is nearly full: ${lines} lines, ${Math.round(Buffer.byteLength(text) / 1024)} KB; only the first ` +
		`${INDEX_MAX_LINES} lines or 16 KB are shown. When a task gives you a moment, merge memories that cover the same ` +
		"point and delete stale ones.)";
}

function writeIndexLine(dir, name, description, type = "") {
	const cleanType = MEMORY_TYPES.includes(String(type || "").toLowerCase()) ? String(type).toLowerCase() : "";
	const tag = cleanType ? ` [${cleanType}]` : "";
	const line = `- [${name}](${name}.md)${tag}: ${description.replace(/\s+/g, " ").trim()}`;
	const lines = readIndex(dir).split(/\r?\n/).filter((l) => l.trim() && !l.startsWith(`- [${name}](`));
	writeFileSync(join(dir, INDEX), `${[line, ...lines].join("\n")}\n`, "utf8");
}

/** Index line descriptions by memory name. */
export function indexDescriptions(dir) {
	const out = {};
	for (const l of readIndex(dir).split(/\r?\n/)) {
		const m = /^- \[([^\]]+)\]\([^)]*\)(?:\s+\[[^\]]+\])?:\s*(.*)$/.exec(l.trim());
		if (m) out[m[1]] = m[2];
	}
	return out;
}

const today = () => new Date().toLocaleDateString("sv-SE");

/** A memory file: its header (updated, pinned, anything else kept as it is) and its text. */
export function parseMemory(text) {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
	if (!m) return { meta: {}, body: text.trim() };
	const meta = {};
	for (const l of m[1].split(/\r?\n/)) {
		const kv = /^([\w-]+):\s*(.*)$/.exec(l.trim());
		if (kv) meta[kv[1]] = kv[2].trim();
	}
	return { meta, body: text.slice(m[0].length).trim() };
}

function formatMemory(meta, body) {
	const head = Object.entries(meta).filter(([, v]) => v !== "" && v !== undefined).map(([k, v]) => `${k}: ${v}`);
	return `---\n${head.join("\n")}\n---\n${body.trim()}\n`;
}

/** "today", "yesterday", "12 days ago" */
export function ageOf(date) {
	const days = Math.round((Date.parse(today()) - Date.parse(date)) / 86400_000);
	if (!Number.isFinite(days)) return "";
	return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
}

/** One memory on disk: its text, when it was last updated (the header, else the file's date) and whether it is pinned. */
export function readMemory(dir, name) {
	const file = join(dir, `${name}.md`);
	if (!existsSync(file)) return null;
	const { meta, body } = parseMemory(readFileSync(file, "utf8"));
	const updated = /^\d{4}-\d{2}-\d{2}$/.test(meta.updated ?? "") ? meta.updated : statSync(file).mtime.toLocaleDateString("sv-SE");
	return { name, meta, body, updated, pinned: /^(true|yes)$/i.test(meta.pinned ?? "") };
}

/** Every memory of a scope, newest first as the index lists them. */
export function listMemories(scope, cwd) {
	const dir = scopeDir(scope, cwd);
	if (!existsSync(dir)) return [];
	const desc = indexDescriptions(dir);
	const order = Object.keys(desc);
	const names = readdirSync(dir).filter((f) => f.endsWith(".md") && f !== INDEX).map((f) => f.slice(0, -3))
		.sort((a, b) => (order.indexOf(a) + 1 || 1e9) - (order.indexOf(b) + 1 || 1e9));
	return names.map((n) => ({ scope, ...readMemory(dir, n), description: desc[n] ?? "" }));
}

function normalizeTags(tags) {
	const raw = Array.isArray(tags) ? tags : String(tags ?? "").split(/[,，]+/);
	const clean = [...new Set(raw.map((t) => String(t ?? "").trim().toLowerCase()).filter(Boolean))];
	return clean.join(", ");
}

/** Search local memories across names, descriptions, types, tags, and full bodies (even past the 200-line index cap). */
export function searchMemories(query, cwd, { scope, type, limit = 15 } = {}) {
	const scopes = scope === "user" || scope === "project" ? [scope] : ["user", "project"];
	const wantType = type && MEMORY_TYPES.includes(String(type).toLowerCase()) ? String(type).toLowerCase() : "";
	const terms = String(query ?? "")
		.trim()
		.toLowerCase()
		.split(/[\s,，;；/]+/)
		.filter(Boolean);
	const results = [];
	for (const sc of scopes) {
		for (const m of listMemories(sc, cwd)) {
			const mType = String(m.meta?.type ?? "").toLowerCase();
			if (wantType && mType !== wantType) continue;
			const nameL = m.name.toLowerCase();
			const descL = (m.description || "").toLowerCase();
			const tagsL = String(m.meta?.tags ?? "").toLowerCase();
			const bodyL = (m.body || "").toLowerCase();
			if (!terms.length) {
				results.push({
					scope: sc,
					name: m.name,
					type: mType,
					tags: m.meta?.tags || "",
					updated: m.updated,
					description: m.description,
					score: 1,
					excerpts: m.body.split(/\r?\n/).filter((l) => l.trim()).slice(0, 1).map((l) => l.slice(0, 160)),
				});
				continue;
			}
			let score = 0;
			let matchedTerms = 0;
			for (const t of terms) {
				let hit = false;
				if (nameL.includes(t)) { score += 5; hit = true; }
				if (tagsL.includes(t) || mType === t) { score += 4; hit = true; }
				if (descL.includes(t)) { score += 3; hit = true; }
				if (bodyL.includes(t)) { score += 2; hit = true; }
				if (hit) matchedTerms++;
			}
			if (!score) continue;
			if (matchedTerms === terms.length) score += 3;
			const excerpts = m.body
				.split(/\r?\n/)
				.filter((l) => {
					const ll = l.toLowerCase();
					return l.trim() && terms.some((t) => ll.includes(t));
				})
				.slice(0, 2)
				.map((l) => l.trim().slice(0, 160));
			results.push({
				scope: sc,
				name: m.name,
				type: mType,
				tags: m.meta?.tags || "",
				updated: m.updated,
				description: m.description,
				score,
				excerpts,
			});
		}
	}
	results.sort((a, b) => b.score - a.score || b.updated.localeCompare(a.updated));
	return results.slice(0, Math.max(1, Math.min(Number(limit) || 15, 50)));
}

export function formatSearchResults(hits, query) {
	if (!hits.length) return `No memories matched "${query}".`;
	return hits.map((h) => {
		const meta = [h.scope, h.type, h.updated].filter(Boolean).join(", ");
		const tags = h.tags ? `  tags: ${h.tags}` : "";
		const head = `- [${h.name}](${h.name}.md) (${meta})${tags}${h.description ? `: ${h.description}` : ""}`;
		const snip = h.excerpts.length ? `\n    ${h.excerpts.join("\n    ")}` : "";
		return `${head}${snip}`;
	}).join("\n");
}

function dropIndexLine(dir, name) {
	const lines = readIndex(dir).split(/\r?\n/).filter((l) => l.trim() && !l.startsWith(`- [${name}](`));
	writeFileSync(join(dir, INDEX), lines.length ? `${lines.join("\n")}\n` : "", "utf8");
}

const GUIDE = unwrap(`You have a memory that lasts across conversations. It is stored on the user's computer as Markdown files.
There are two scopes:
- user: about the user, in every project: their role, preferences, how they want you to work, corrections they gave you.
- project: about this project folder: decisions and their reasons, conventions, where things live, known pitfalls.

Classify memories with \`type\` when saving:
- user: role, expertise, preferences, communication habits;
- feedback: corrections and confirmed approaches ("don't do X", "always Y");
- project: ongoing work, architectural decisions, non-obvious build/test pitfalls;
- reference: pointers to external systems, dashboards, specs, or repos.

Only the index of each scope is shown below, newest first. When an index line looks relevant to the task, read that
memory with the memory tool (action "read") before relying on it; it tells you how old the memory is. Use action
"search" to find memories by keyword, tag, or body text (including older entries beyond the 200-line index limit).

Save a memory (action "save") when:
- the user asks you to remember something, corrects how you work ("don't do X", "always Y"), or confirms a
  non-obvious way of working ("yes, exactly", or accepts an unusual choice without pushback). Write the rule, then a
  "Why:" line (the reason, as the user gave it) and a "How to apply:" line (when it applies), so that later you can
  judge cases the rule does not name;
- you learn a fact about the user or the project that will matter in later conversations and is not written in the
  code, the git history or the project's AGENTS.md;
- you worked something out with real effort (a non-obvious build step, the cause of a confusing failure).

Do not save what the code, the git history or AGENTS.md already record, details that matter only to this
conversation, secrets, passwords, keys, or personal data about other people. Asked to remember such a thing, save
what was non-obvious about it. Keep each memory short and specific, and write dates as absolute dates (2026-03-05,
not "next Thursday"). Before saving, look in the index for a memory that already covers the point: read it and save
the merged content under its name with replace: true, rather than a near-duplicate under a new name. Delete memories
that turn out to be wrong. When the user asks you to forget something, delete it.

A memory says what was true when it was written. Before you rely on or recommend a file, function, setting or path
that a memory names, check that it still exists. If a memory disagrees with the code or with what the user says now,
trust the code and the user, and fix the memory. Rules in AGENTS.md and the user's current instructions take
priority over memories.`);

/** The system prompt section: what memory is, plus the indexes. */
export function memorySection(cwd) {
	const user = loadIndex(scopeDir("user", cwd));
	const project = loadIndex(scopeDir("project", cwd));
	return `${GUIDE}

User memory index (this computer):
${user || "(empty)"}${indexFullNote(scopeDir("user", cwd))}

Project memory index (${basename(cwd)}):
${project || "(empty)"}${indexFullNote(scopeDir("project", cwd))}`;
}

const Params = Type.Object({
	action: StringEnum(["save", "read", "delete", "list", "search"], {
		description: "save: create/update a memory (existing name needs replace: true); read: show one memory; delete; list: both indexes; search: search names, descriptions, tags, and full bodies across scopes",
	}),
	scope: Type.Optional(StringEnum(["user", "project"], {
		description: "user: every project on this computer; project: this folder only. Default project (for search, omit to search both scopes).",
	})),
	name: Type.Optional(Type.String({ description: "Short file name, e.g. test-database or prefers-chinese-replies" })),
	type: Type.Optional(StringEnum(MEMORY_TYPES, {
		description: "save/search: category (user, feedback, project, reference)",
	})),
	tags: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], {
		description: "save: comma-separated or list of keywords to improve search recall",
	})),
	query: Type.Optional(Type.String({ description: "search: keywords to match against names, descriptions, tags, and bodies" })),
	description: Type.Optional(Type.String({ description: "save: one line for the index, saying when this memory is useful" })),
	content: Type.Optional(Type.String({ description: "save: the memory itself, in Markdown. Keep it short. For a rule: the rule, then a Why: line and a How to apply: line." })),
	replace: Type.Optional(Type.Boolean({ description: "save: true to overwrite an existing memory of this name (merge the old content into the new first)" })),
});

/** What a save answers when the name is taken and the content differs: nothing is written. */
const exists = (scope, name, old) => `A ${scope} memory named "${name}" already exists and your content is different, so nothing was saved. ` +
	"Its current content:\n\n" + `${old.trim()}\n\n` +
	'Merge what is still true in it into your new content and save again with replace: true, or save under another name.';

function runMemory(params, cwd) {
	const scope = params.scope === "user" ? "user" : "project";
	const dir = scopeDir(scope, cwd);
	const name = slug(params.name);
	const text = (t, extra = {}) => ({ content: [{ type: "text", text: t }], details: { action: params.action, scope, name, ...extra } });

	if (params.action === "list") {
		return text(`User memory:\n${loadIndex(scopeDir("user", cwd)) || "(empty)"}\n\nProject memory:\n${loadIndex(scopeDir("project", cwd)) || "(empty)"}`);
	}
	if (params.action === "search") {
		const query = String(params.query ?? params.name ?? "").trim();
		const hits = searchMemories(query, cwd, {
			scope: params.scope === "user" || params.scope === "project" ? params.scope : undefined,
			type: params.type,
		});
		return text(formatSearchResults(hits, query || params.type || "*"), { count: hits.length });
	}
	if (params.action === "read") {
		if (!name) return text(loadIndex(dir) || `(no ${scope} memories yet)`);
		const m = readMemory(dir, name);
		if (!m) throw new Error(`No ${scope} memory named "${name}". Index:\n${loadIndex(dir) || "(empty)"}`);
		const metaParts = [
			`updated ${m.updated}, ${ageOf(m.updated)}`,
			m.meta?.type ? `type: ${m.meta.type}` : "",
			m.meta?.tags ? `tags: ${m.meta.tags}` : "",
			m.pinned ? "pinned" : "",
		].filter(Boolean);
		return text(`(${metaParts.join("; ")})\n\n${m.body}`);
	}
	if (!name) throw new Error("name is required");
	if (params.action === "delete") {
		rmSync(join(dir, `${name}.md`), { force: true });
		dropIndexLine(dir, name);
		return text(`Deleted ${scope} memory "${name}".`);
	}
	if (params.action === "save") {
		const content = String(params.content ?? "").trim();
		const description = String(params.description ?? "").trim() || content.split("\n")[0].slice(0, 120);
		if (!content) throw new Error("content is required");
		if (Buffer.byteLength(content) > MEMORY_MAX_BYTES) throw new Error("A memory must be under 16 KB: keep only what matters later");
		const old = readMemory(dir, name);
		if (old && !params.replace) {
			if (old.body === content) return text(`Memory "${name}" already has this content; nothing to do.`);
			return text(exists(scope, name, old.body));
		}
		mkdirSync(dir, { recursive: true });
		if (scope === "project") writeFileSync(join(dir, ".folder"), cwd, "utf8"); // which folder this is, for people
		const type = params.type && MEMORY_TYPES.includes(String(params.type).toLowerCase())
			? String(params.type).toLowerCase()
			: (old?.meta?.type || "");
		const tags = params.tags !== undefined ? normalizeTags(params.tags) : (old?.meta?.tags || "");
		const nextMeta = { ...old?.meta, updated: today() };
		if (type) nextMeta.type = type;
		if (tags) nextMeta.tags = tags;
		writeFileSync(join(dir, `${name}.md`), formatMemory(nextMeta, content), "utf8");
		writeIndexLine(dir, name, description, type);
		return text(`Saved ${scope} memory "${name}".`);
	}
	throw new Error(`unknown action ${params.action}`);
}

/** Text for /memory: where the files are and what is in the indexes. */
export function describeMemory(cwd) {
	const u = scopeDir("user", cwd);
	const p = scopeDir("project", cwd);
	const count = (d) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".md") && f !== INDEX).length : 0);
	return [
		`User memory (${count(u)}): ${u}`,
		loadIndex(u) || "  (empty)",
		"",
		`Project memory (${count(p)}): ${p}`,
		loadIndex(p) || "  (empty)",
		"",
		"They are plain Markdown files: edit or delete them in any editor. Use /memory search <query> to search,",
		"/memory [user] <text> to save a note, or turn memory off with: ferry config set memory false",
	].join("\n");
}

const tell = (ctx, text) => (ctx.hasUI ? ctx.ui.notify(text, "info") : process.stdout.write(`${text}\n`));

export function createMemory(cfg) {
	return (pi) => {
		if (cfg.memory === false) return;
		pi.registerTool({
			name: "memory",
			label: "Memory",
			description: "Read, search, and write your local memory that lasts across conversations (user scope and project scope). " +
				"Saving under a name that exists does not overwrite it: you get the old content back, then save again with replace: true. " +
				"Only the indexes are in your instructions. Before a step that an index line is about, read that memory first and follow it; use action 'search' to look up older or tagged notes.",
			promptSnippet: "Save, read, search and delete local memories that last across conversations",
			parameters: Params,
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
			async execute(_id, params, _signal, _onUpdate, ctx) {
				return runMemory(params, ctx?.cwd ?? process.cwd());
			},
		});
		pi.on("before_agent_start", (event, ctx) => {
			event.systemPromptOptions.sections.ferry_memory = memorySection(ctx?.cwd ?? process.cwd());
		});
		pi.registerCommand("memory", {
			description: "Show local memories; /memory search <query> searches all memories; /memory [user] <text> saves a note",
			handler: async (args, ctx) => {
				const cwd = ctx.cwd ?? process.cwd();
				let text = String(args ?? "").trim();
				if (!text) return tell(ctx, describeMemory(cwd), "info");
				if (/^search\s+/i.test(text)) {
					const q = text.replace(/^search\s+/i, "").trim();
					const hits = searchMemories(q, cwd);
					return tell(ctx, formatSearchResults(hits, q), "info");
				}
				let scope = "project";
				if (/^user\s+/i.test(text)) {
					scope = "user";
					text = text.replace(/^user\s+/i, "");
				}
				const name = slug(text.split(/\s+/).slice(0, 6).join("-")) || `note-${Date.now()}`;
				const params = { action: "save", scope, name, description: text.slice(0, 120), content: text, replace: true };
				try {
					const r = runMemory(params, cwd);
					tell(ctx, r.content[0].text, "info");
				} catch (e) {
					tell(ctx, e.message, "info");
				}
			},
		});
	};
}

export { runMemory, runMemory as _runMemory };

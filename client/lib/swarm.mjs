// Peer-to-peer multi-agent Swarm (`/swarm` + shared durable message board).
//
// Follows Antigravity's native_swarm model:
// - Durable append-only `board.jsonl` + atomic `members.json` under `<FERRY_HOME>/swarms/<id>/`.
// - Named persistent worker sessions that park in `waiting` at zero token cost and wake reactively
//   only on `@name`, numbered `@prefix`, `@all`, or `@#channel` mentions (or any post when parked
//   with `mentions_only: false`).
// - Optional `git worktree` isolation (`workspace: "share"`) for parallel code authors.
// - Deterministic deadlock/stall detection waking the coordinator whenever all live workers are
//   asleep without a closing `[done]` post.
// - Zero tool-schema overhead outside `/swarm`: swarm tools are activated only when a swarm runs.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { cleanOldFiles, FERRY_HOME, findFerryModel } from "./config.mjs";
import { createGitWorktree, createTranscript, discoverAgents, removeGitWorktree, withSlot } from "./subagent.mjs";
import { promptWithRecovery } from "./upload.mjs";

export const SWARMS_DIR = join(FERRY_HOME, "swarms");
const SWARM_SKILL = fileURLToPath(new URL("../skills/swarm/SKILL.md", import.meta.url));
export const SWARM_TOOLS = ["swarm", "post_message", "read_board", "swarm_wait"];
export const MAIN_CHANNEL = "main";
export const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
export const VERIFIER_BLOCKED_TOOLS = new Set(["write", "edit", "office_edit", "office_create", "image_create"]);
const VERIFIER_TOOLS = ["read", "grep", "find", "ls", "office_read", "web_fetch", "web_search", "bash"];
const FORK_MAX_BYTES = 20 * 1024;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const CHANNEL_RE = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED_NAMES = new Set(["all", "coordinator"]);
const RESERVED_CHANNELS = new Set(["main", "all", "here"]);
const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;

// ---------- pure mention & channel visibility rules (matching Antigravity channels.mjs) ----------

function namedToken(lowerText, lowerName) {
	if (!lowerName) return false;
	for (let i = lowerText.indexOf("@"); i >= 0; i = lowerText.indexOf("@", i + 1)) {
		if (i > 0) {
			const before = [...lowerText.slice(Math.max(0, i - 2), i)].pop();
			if (NAME_RUNE.test(before)) continue;
		}
		if (!lowerText.startsWith(lowerName, i + 1)) continue;
		const j = i + 1 + lowerName.length;
		if (j >= lowerText.length) return true;
		if (!NAME_RUNE.test(String.fromCodePoint(lowerText.codePointAt(j)))) return true;
	}
	return false;
}

function named(lowerText, lowerName) {
	if (namedToken(lowerText, lowerName)) return true;
	const m = /^(.+)-\d+$/.exec(lowerName);
	return m ? namedToken(lowerText, m[1]) : false;
}

/** Whether `text` addresses `name` (exact `@name`, numbered `@prefix`, or `@all`). */
export function mentions(text, name) {
	const lower = String(text ?? "").toLowerCase();
	return named(lower, String(name ?? "").toLowerCase()) || named(lower, "all");
}

/** All `@#channel` mentions in `text` (lowercased, deduplicated). */
export function channelMentions(text) {
	const lower = String(text ?? "").toLowerCase();
	const out = [];
	for (let i = lower.indexOf("@#"); i >= 0; i = lower.indexOf("@#", i + 1)) {
		if (i > 0 && NAME_RUNE.test([...lower.slice(Math.max(0, i - 2), i)].pop())) continue;
		let j = i + 2;
		while (j < lower.length) {
			const r = String.fromCodePoint(lower.codePointAt(j));
			if (!NAME_RUNE.test(r)) break;
			j += r.length;
		}
		const name = lower.slice(i + 2, j);
		if ((name === MAIN_CHANNEL || (CHANNEL_RE.test(name) && !RESERVED_CHANNELS.has(name))) && !out.includes(name)) {
			out.push(name);
		}
	}
	return out;
}

/** Effective channel set: coordinator sees `["*"]`; workers see `main` + their subscribed channels. */
export function effectiveChannels(member) {
	if (!member) return [];
	if (member.role === "coordinator") return ["*"];
	return Array.isArray(member.channels) ? member.channels : [];
}

/** Whether a member with channel set `set` sees a message posted to `channel`. */
export function memberSees(channel, set) {
	const ch = channel || MAIN_CHANNEL;
	if (ch === MAIN_CHANNEL) return true;
	return set.includes("*") || set.includes(ch);
}

/** Whether `text` wakes `member` (direct `@name`/`@prefix`/`@all` crosses channels; `@#c` wakes active subscribers). */
export function mentionsIn(text, name, set, isChannelActive) {
	if (mentions(text, name)) return true;
	if (!isChannelActive) return false;
	const all = set.includes("*");
	return channelMentions(text).some((c) => c !== MAIN_CHANNEL && (all || set.includes(c)) && isChannelActive(c));
}

export function validateWorkerName(name) {
	const s = String(name ?? "").trim();
	if (!NAME_RE.test(s) || RESERVED_NAMES.has(s) || s.startsWith("coordinator-")) {
		throw new Error(`Invalid worker name "${s}": use lowercase a-z, 0-9, -, _ (1-24 chars), not "all" or "coordinator".`);
	}
	return s;
}

/** Hard tool_call guard ensuring a `verifier` worker can never edit product files. */
export function verifierGuard(name = "verifier") {
	return (pi) => pi.on("tool_call", (event) => {
		if (!VERIFIER_BLOCKED_TOOLS.has(event.toolName)) return undefined;
		return {
			block: true,
			reason: `Swarm worker "${name}" has role "verifier" and cannot modify files (${event.toolName}). ` +
				"Post the concrete defect (file, line, reproduction) to the owning @author on the board instead.",
		};
	});
}

/** Resolve a swarm worker role into agent type, toolsOverride, default model, guard, and role guidance. */
export function resolveRoleSpec(role, cwd) {
	const raw = String(role || "worker").trim();
	const key = raw.toLowerCase();
	if (key === "worker" || key === "author") {
		return {
			role: key,
			agent: "general",
			toolsOverride: undefined,
			defaultModel: "",
			readOnlyWriteGuard: false,
			extraPrompt: "",
		};
	}
	if (key === "verifier") {
		return {
			role: "verifier",
			agent: "review",
			toolsOverride: VERIFIER_TOOLS,
			defaultModel: "",
			readOnlyWriteGuard: true,
			extraPrompt:
				"Role: independent verifier. You CANNOT edit or write product files; you may read files and run tests/builds/linters via bash. " +
				"Verify claims against actual files and command output. If you find defects, post exact file/line/command evidence to the owning @author (not @coordinator). " +
				"Post `@coordinator [done] <verified checks>` only when every check passes.",
		};
	}
	if (key === "explorer" || key === "explore") {
		return {
			role: "explorer",
			agent: "explore",
			toolsOverride: undefined,
			defaultModel: "",
			readOnlyWriteGuard: true,
			extraPrompt:
				"Role: read-only codebase explorer. Search broadly first (grep/find), read only relevant line ranges, and post concise file:line findings on the board.",
		};
	}
	if (key === "researcher" || key === "research") {
		return {
			role: "researcher",
			agent: "research",
			toolsOverride: undefined,
			defaultModel: "",
			readOnlyWriteGuard: true,
			extraPrompt:
				"Role: web/spec researcher. Gather primary sources with URLs and dates, keep facts separate from conclusions, and post concise findings on the board.",
		};
	}
	const custom = discoverAgents(cwd).find((a) => a.name.toLowerCase() === key);
	if (custom) {
		return {
			role: custom.name,
			agent: custom,
			toolsOverride: custom.tools ?? undefined,
			defaultModel: custom.model || "",
			readOnlyWriteGuard: false,
			extraPrompt: custom.prompt ? `Custom agent role (${custom.name}):\n${custom.prompt}` : "",
		};
	}
	throw new Error(`Unknown swarm role "${raw}". Use worker, author, verifier, explorer, researcher, or an agent from .ferry/agents/*.md.`);
}

const textOfContent = (content) => typeof content === "string"
	? content
	: (Array.isArray(content) ? content : [])
		.map((c) => {
			if (c?.type === "text") return c.text;
			if (c?.type === "toolCall") return `[call ${c.name}(${JSON.stringify(c.arguments ?? {}).slice(0, 200)})]`;
			if (c?.type === "image") return "[image]";
			return "";
		})
		.filter(Boolean)
		.join("\n");

/** Format recent session branch entries into a compact bounded snapshot for warm-context `fork`. */
export function formatBranchSnapshot(entries, maxBytes = FORK_MAX_BYTES) {
	if (!Array.isArray(entries) || !entries.length) return "";
	const blocks = [];
	for (const e of entries) {
		if (e?.type !== "message" || !e.message) continue;
		const role = e.message.role;
		if (role === "user") {
			const t = textOfContent(e.message.content).trim();
			if (t) blocks.push(`User: ${t.slice(0, 2000)}`);
		} else if (role === "assistant") {
			const t = textOfContent(e.message.content).trim();
			if (t) blocks.push(`Assistant: ${t.slice(0, 2000)}`);
		} else if (role === "toolResult") {
			const t = textOfContent(e.message.content).trim().replace(/\s+/g, " ");
			const name = e.message.toolName || "tool";
			if (t) blocks.push(`Tool(${name}${e.message.isError ? " ERR" : ""}): ${t.slice(0, 500)}`);
		}
	}
	// Keep the most recent blocks within maxBytes
	const kept = [];
	let bytes = 0;
	for (let i = blocks.length - 1; i >= 0; i--) {
		const b = blocks[i];
		const len = Buffer.byteLength(b) + 2;
		if (bytes + len > maxBytes && kept.length) break;
		kept.push(b);
		bytes += len;
	}
	kept.reverse();
	return kept.join("\n\n");
}

function shortActivity(toolName, args) {
	const a = args ?? {};
	const raw = String(a.command ?? a.path ?? a.pattern ?? a.query ?? a.text ?? a.action ?? "").replace(/\s+/g, " ").trim();
	return raw ? `${toolName} ${raw.length > 48 ? `${raw.slice(0, 48)}...` : raw}` : toolName;
}

// ---------- durable file-backed board ----------

function atomicJson(file, obj) {
	const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
	writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
	renameSync(tmp, file);
}

export class SwarmBoard {
	constructor(dir, { id, title = "" } = {}) {
		this.dir = dir;
		this.boardFile = join(dir, "board.jsonl");
		this.membersFile = join(dir, "members.json");
		mkdirSync(dir, { recursive: true });
		this.id = id || `swarm-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
		this.title = title;
		this.createdAt = new Date().toISOString();
		this.closed = false;
		this.posts = [];
		this.channels = {}; // name -> { topic, creator, archived }
		this.members = {
			coordinator: {
				name: "coordinator",
				role: "coordinator",
				model: "",
				state: "working",
				wake_mode: "mentions",
				wait_since: 0,
				last_read_seq: 0,
				last_post_seq: 0,
				channels: ["*"],
				workspace: "inherit",
				worktree_path: "",
				repo_root: "",
				added_by: "user",
				killed: false,
				steps: 0,
				activity: "",
				last_error: "",
				forked_from: "",
				transcript: "",
			},
		};
		this.saveRoster();
	}

	static load(dir) {
		const meta = JSON.parse(readFileSync(join(dir, "members.json"), "utf8"));
		const b = new SwarmBoard(dir, { id: meta.id, title: meta.title });
		b.createdAt = meta.created_at ?? b.createdAt;
		b.closed = Boolean(meta.closed);
		b.channels = meta.channels ?? {};
		b.members = meta.members ?? b.members;
		b.posts = [];
		if (existsSync(b.boardFile)) {
			for (const line of readFileSync(b.boardFile, "utf8").split(/\r?\n/)) {
				if (!line.trim()) continue;
				try {
					b.posts.push(JSON.parse(line));
				} catch {
					// ignore torn tail line
				}
			}
		}
		return b;
	}

	get head() {
		return this.posts.length ? this.posts[this.posts.length - 1].seq : 0;
	}

	saveRoster() {
		atomicJson(this.membersFile, {
			id: this.id,
			title: this.title,
			created_at: this.createdAt,
			closed: this.closed,
			channels: this.channels,
			members: this.members,
		});
	}

	setTitle(title) {
		this.title = String(title ?? "").trim().slice(0, 120);
		this.saveRoster();
	}

	isChannelActive(ch) {
		if (ch === MAIN_CHANNEL) return true;
		const info = this.channels[ch];
		return Boolean(info && !info.archived);
	}

	createChannel(name, topic = "", creator = "coordinator") {
		const ch = String(name ?? "").trim().toLowerCase();
		if (!CHANNEL_RE.test(ch) || RESERVED_CHANNELS.has(ch)) {
			throw new Error(`Invalid channel name "${ch}" (use lowercase a-z, 0-9, -, not main/all/here).`);
		}
		if (this.channels[ch]) throw new Error(`Channel #${ch} already exists.`);
		this.channels[ch] = { topic: String(topic ?? "").slice(0, 200), creator, archived: false };
		this.saveRoster();
		return this.post(creator, `Created channel #${ch}${topic ? `: ${topic}` : ""}`, {
			channel: MAIN_CHANNEL,
			control: { op: "create", channel: ch, topic: this.channels[ch].topic },
		});
	}

	archiveChannel(name, actor = "coordinator") {
		const ch = String(name ?? "").trim().toLowerCase();
		if (!this.channels[ch]) throw new Error(`Unknown channel #${ch}.`);
		this.channels[ch].archived = true;
		this.saveRoster();
		return this.post(actor, `Archived channel #${ch}.`, {
			channel: MAIN_CHANNEL,
			control: { op: "archive", channel: ch },
		});
	}

	subscribe(channel, memberName, actor = "coordinator") {
		const ch = String(channel ?? "").trim().toLowerCase();
		if (!this.isChannelActive(ch) || ch === MAIN_CHANNEL) throw new Error(`Channel #${ch} is not an active custom channel.`);
		const m = this.members[memberName];
		if (!m || m.killed) throw new Error(`Unknown or killed member "${memberName}".`);
		if (!Array.isArray(m.channels)) m.channels = [];
		if (!m.channels.includes(ch)) m.channels.push(ch);
		this.saveRoster();
		return this.post(actor, `Subscribed @${memberName} to #${ch}.`, {
			channel: ch,
			control: { op: "subscribe", channel: ch, members: [memberName] },
		});
	}

	unsubscribe(channel, memberName, actor = "coordinator") {
		const ch = String(channel ?? "").trim().toLowerCase();
		const m = this.members[memberName];
		if (!m) throw new Error(`Unknown member "${memberName}".`);
		if (Array.isArray(m.channels)) m.channels = m.channels.filter((c) => c !== ch);
		this.saveRoster();
		return this.post(actor, `Unsubscribed ${memberName} from #${ch}.`, {
			channel: ch,
			control: { op: "unsubscribe", channel: ch, members: [memberName] },
		});
	}

	addMember(spec) {
		const name = validateWorkerName(spec.name);
		if (this.members[name]) throw new Error(`Member "${name}" already exists (killed names cannot be reused).`);
		const channels = (spec.channels ?? []).map((c) => String(c).toLowerCase()).filter((c) => c !== MAIN_CHANNEL);
		for (const c of channels) {
			if (!this.isChannelActive(c)) throw new Error(`Channel #${c} does not exist or is archived.`);
		}
		this.members[name] = {
			name,
			role: spec.role || "worker",
			model: spec.model || "",
			state: "waiting",
			wake_mode: "mentions",
			wait_since: this.head,
			last_read_seq: this.head,
			last_post_seq: 0,
			channels,
			workspace: spec.workspace || "inherit",
			worktree_path: spec.worktree_path || "",
			repo_root: spec.repo_root || "",
			added_by: spec.added_by || "coordinator",
			killed: false,
			steps: 0,
			activity: "",
			last_error: "",
			forked_from: spec.forked_from || "",
			transcript: spec.transcript || "",
		};
		this.saveRoster();
		return this.members[name];
	}

	post(agent, text, { channel, control } = {}) {
		const sender = this.members[agent];
		const ch = String(channel || (sender?.channels?.[0] && sender.channels[0] !== "*" ? sender.channels[0] : MAIN_CHANNEL)).toLowerCase();
		if (ch !== MAIN_CHANNEL && !this.isChannelActive(ch)) {
			throw new Error(`Channel #${ch} does not exist or is archived.`);
		}
		const seq = this.head + 1;
		const entry = {
			seq,
			agent,
			text: String(text ?? ""),
			time: new Date().toISOString(),
			...(ch !== MAIN_CHANNEL ? { channel: ch } : {}),
			...(control ? { control } : {}),
		};
		this.posts.push(entry);
		appendFileSync(this.boardFile, JSON.stringify(entry) + "\n", "utf8");
		if (sender) {
			sender.last_post_seq = seq;
			sender.last_read_seq = Math.max(sender.last_read_seq, seq);
			this.saveRoster();
		}
		if (agent === "coordinator" && /^\[done\]/i.test(entry.text.trim()) && !entry.text.includes("@")) {
			this.closed = true;
			this.saveRoster();
		}
		return entry;
	}

	read(viewer, { since = 0, limit = 50, channel } = {}) {
		const m = this.members[viewer];
		const set = effectiveChannels(m);
		const wantCh = channel ? String(channel).toLowerCase() : "";
		const filtered = this.posts.filter((p) => {
			if (p.seq <= since) return false;
			const ch = p.channel || MAIN_CHANNEL;
			if (wantCh === "*") return true;
			if (wantCh) return ch === wantCh;
			return memberSees(ch, set);
		});
		const sliced = filtered.slice(0, Math.max(1, Math.min(Number(limit) || 50, 200)));
		if (m && sliced.length) {
			m.last_read_seq = Math.max(m.last_read_seq, sliced[sliced.length - 1].seq);
			this.saveRoster();
		}
		return { head: this.head, posts: sliced, more: filtered.length > sliced.length };
	}

	statusRows() {
		return Object.values(this.members).map((m) => ({
			name: m.name,
			role: m.role,
			state: m.killed ? "killed" : m.state,
			model: m.model || "(default)",
			wake_mode: m.wake_mode,
			unread: Math.max(0, this.head - (m.last_read_seq || 0)),
			last_post_seq: m.last_post_seq || 0,
			channels: m.role === "coordinator" ? ["*"] : [MAIN_CHANNEL, ...(m.channels ?? [])],
			workspace: m.worktree_path || m.workspace,
			steps: m.steps || 0,
			activity: m.activity || "",
			last_error: m.last_error || "",
			forked_from: m.forked_from || "",
			transcript: m.transcript || "",
		}));
	}
}

export function formatPosts(posts) {
	if (!posts.length) return "(no new posts)";
	return posts.map((p) => {
		const ch = p.channel ? ` [#${p.channel}]` : "";
		const t = String(p.time ?? "").slice(11, 19);
		return `#${p.seq} [${t}]${ch} ${p.agent}: ${p.text}`;
	}).join("\n");
}

export function formatStatus(board) {
	const rows = board.statusRows();
	const live = rows.filter((r) => r.state !== "killed");
	const killed = rows.length - live.length;
	const head = `Swarm "${board.title || board.id}" (head #${board.head}, ${live.length} live${killed ? `, ${killed} killed` : ""})`;
	const lines = live.map((r) => {
		const extra = [
			r.steps ? `steps=${r.steps}` : "",
			r.activity ? `now="${r.activity}"` : "",
			r.forked_from ? `fork=${r.forked_from}` : "",
			r.last_error ? `err="${r.last_error.slice(0, 60)}"` : "",
		].filter(Boolean).join("  ");
		return `  ${r.name.padEnd(16)} ${r.role.padEnd(11)} ${r.state.padEnd(8)} model=${r.model}  unread=${r.unread}  last=#${r.last_post_seq}  ch=${r.channels.join(",")}  ws=${r.workspace}${extra ? `  ${extra}` : ""}`;
	});
	return [head, ...lines].join("\n");
}

// ---------- worker prompt & runtime ----------

function workerInstructions(name, addedBy, workspaceNote, roleExtra = "") {
	return [
		`<swarm_worker>`,
		`You are worker "${name}" in a Ferry multi-agent swarm (added by ${addedBy}).`,
		roleExtra,
		workspaceNote,
		`Your tools include \`post_message\`, \`read_board\`, \`swarm_wait\`, and \`swarm\` (to spawn/manage helpers if your slice splits cleanly).`,
		`Rules:`,
		`- Cite earlier board posts by sequence number (#4) rather than copy-pasting them.`,
		`- Every @mention wakes that agent and costs a turn. Address ONLY who must act next (peer handoff or @${addedBy}); never CC @coordinator unnecessarily.`,
		`- Post concise updates (<= 1,500 chars) and start your final completion post with "@${addedBy} [done] <summary>".`,
		`- When you have nothing left to do right now, stop or call \`swarm_wait\` to park at zero cost until mentioned again.`,
		`</swarm_worker>`,
	].filter(Boolean).join("\n");
}

/**
 * Coordinates the durable board, persistent worker sessions, reactive @mention wakeups,
 * `swarm_wait` promises, and deterministic stall detection.
 * `deps.createWorkerRunner` is injectable for fast unit tests without real LLM calls.
 */
export class SwarmRuntime {
	constructor(cfg, { cwd, ctx, pi, onUpdate, deps = {} } = {}) {
		this.cfg = cfg;
		this.cwd = cwd ?? ctx?.cwd ?? process.cwd();
		this.ctx = ctx;
		this.pi = pi;
		this.onUpdate = onUpdate;
		this.deps = deps;
		const id = `swarm-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
		this.board = new SwarmBoard(join(SWARMS_DIR, id), { id });
		this.workers = new Map(); // name -> { session, runner, controller, queued, pendingWake, running }
		this.waiters = new Set(); // { viewer, since, mentionsOnly, resolve }
		this.disposed = false;
	}

	_emitUpdate() {
		this.onUpdate?.(this.board);
	}

	_workerMatchesPost(m, entry) {
		if (!m || m.killed || m.name === entry.agent) return false;
		const set = effectiveChannels(m);
		const ch = entry.channel || MAIN_CHANNEL;
		if (mentionsIn(entry.text, m.name, set, (c) => this.board.isChannelActive(c))) return true;
		if (m.wake_mode === "anything" && memberSees(ch, set)) return true;
		return false;
	}

	_notifyWaiters(entry) {
		for (const w of [...this.waiters]) {
			if (entry.seq <= w.since) continue;
			if (w.viewer === entry.agent) continue;
			const m = this.board.members[w.viewer];
			const set = effectiveChannels(m);
			const ch = entry.channel || MAIN_CHANNEL;
			const match = w.mentionsOnly
				? mentionsIn(entry.text, w.viewer, set, (c) => this.board.isChannelActive(c))
				: memberSees(ch, set);
			if (match) {
				this.waiters.delete(w);
				w.resolve({ wokenBy: entry, stall: false });
			}
		}
	}

	_checkStall() {
		if (this.board.closed || this.disposed) return;
		const liveWorkers = Object.values(this.board.members).filter((m) => m.role !== "coordinator" && !m.killed);
		if (!liveWorkers.length) return;
		const anyWorking = liveWorkers.some((m) => m.state === "working" || this.workers.get(m.name)?.pendingWake);
		if (anyWorking) return;
		// Every live worker is waiting and nothing is queued: wake any coordinator waiter with a deterministic stall notice.
		for (const w of [...this.waiters]) {
			if (w.viewer !== "coordinator") continue;
			this.waiters.delete(w);
			const unread = this.board.read("coordinator", { since: w.since, limit: 50 });
			w.resolve({
				wokenBy: null,
				stall: true,
				unread: unread.posts,
				note: `All ${liveWorkers.length} live worker(s) are waiting and none are working. Check unread posts or assign the next step.`,
			});
		}
	}

	post(agent, text, opts = {}) {
		const entry = this.board.post(agent, text, opts);
		this._notifyWaiters(entry);
		for (const m of Object.values(this.board.members)) {
			if (m.role === "coordinator") continue;
			if (this._workerMatchesPost(m, entry)) this._wakeWorker(m.name);
		}
		this._emitUpdate();
		return entry;
	}

	waitForBoard(viewer, { since, mentionsOnly = true, timeoutMs = 300_000, signal } = {}) {
		const m = this.board.members[viewer];
		const baseSince = since ?? (m?.last_read_seq ?? 0);
		if (m) {
			m.wake_mode = mentionsOnly ? "mentions" : "anything";
			m.wait_since = baseSince;
			this.board.saveRoster();
		}
		// Check if a matching post is already on the board past `baseSince`
		const set = effectiveChannels(m);
		const existing = this.board.posts.find((p) => {
			if (p.seq <= baseSince || p.agent === viewer) return false;
			const ch = p.channel || MAIN_CHANNEL;
			return mentionsOnly
				? mentionsIn(p.text, viewer, set, (c) => this.board.isChannelActive(c))
				: memberSees(ch, set);
		});
		if (existing) {
			const unread = this.board.read(viewer, { since: baseSince, limit: 50 });
			return Promise.resolve({ wokenBy: existing, stall: false, posts: unread.posts });
		}
		// For coordinator: if all workers are already idle right now, return stall immediately instead of hanging
		if (viewer === "coordinator") {
			const liveWorkers = Object.values(this.board.members).filter((x) => x.role !== "coordinator" && !x.killed);
			const anyWorking = liveWorkers.some((x) => x.state === "working" || this.workers.get(x.name)?.pendingWake);
			if (liveWorkers.length > 0 && !anyWorking && !this.board.closed) {
				const unread = this.board.read("coordinator", { since: baseSince, limit: 50 });
				return Promise.resolve({
					wokenBy: null,
					stall: true,
					posts: unread.posts,
					note: `All ${liveWorkers.length} live worker(s) are waiting and none are working.`,
				});
			}
		}
		return new Promise((resolveWait) => {
			const waiter = {
				viewer,
				since: baseSince,
				mentionsOnly,
				resolve: (info) => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					const unread = this.board.read(viewer, { since: baseSince, limit: 50 });
					resolveWait({ ...info, posts: unread.posts });
				},
			};
			const onAbort = () => {
				this.waiters.delete(waiter);
				const unread = this.board.read(viewer, { since: baseSince, limit: 50 });
				resolveWait({ wokenBy: null, stall: false, aborted: true, posts: unread.posts });
			};
			const timer = setTimeout(() => {
				this.waiters.delete(waiter);
				const unread = this.board.read(viewer, { since: baseSince, limit: 50 });
				resolveWait({ wokenBy: null, stall: false, timedOut: true, posts: unread.posts });
			}, timeoutMs);
			timer.unref?.();
			signal?.addEventListener("abort", onAbort, { once: true });
			this.waiters.add(waiter);
		});
	}

	_extractForkContext(sourceName) {
		const src = String(sourceName ?? "").trim();
		if (!src) return "";
		if (src === "coordinator") {
			const entries = this.ctx?.sessionManager?.getBranch?.() ?? this.deps.getCoordinatorBranch?.() ?? [];
			const snap = formatBranchSnapshot(entries, FORK_MAX_BYTES);
			if (snap) return `<forked_context from="coordinator">\n${snap}\n</forked_context>`;
			const recent = this.board.posts.slice(-20);
			return recent.length ? `<forked_context from="coordinator">\n${formatPosts(recent)}\n</forked_context>` : "";
		}
		const m = this.board.members[src];
		if (!m) throw new Error(`Cannot fork from unknown member "${src}".`);
		const w = this.workers.get(src);
		const branch = w?.session?.sessionManager?.getBranch?.() ?? w?.runner?.getBranch?.();
		if (Array.isArray(branch) && branch.length) {
			const snap = formatBranchSnapshot(branch, FORK_MAX_BYTES);
			if (snap) return `<forked_context from="${src}">\n${snap}\n</forked_context>`;
		}
		if (m.transcript && existsSync(m.transcript)) {
			const raw = readFileSync(m.transcript, "utf8");
			const tail = Buffer.byteLength(raw) > FORK_MAX_BYTES
				? `...(earlier transcript omitted)\n${raw.slice(-FORK_MAX_BYTES)}`
				: raw;
			if (tail.trim()) return `<forked_context from="${src}">\n${tail.trim()}\n</forked_context>`;
		}
		const authored = this.board.posts.filter((p) => p.agent === src || mentions(p.text, src)).slice(-20);
		return authored.length ? `<forked_context from="${src}">\n${formatPosts(authored)}\n</forked_context>` : "";
	}

	inspectWorker(name, lines = 60) {
		const m = this.board.members[name];
		if (!m) throw new Error(`Unknown worker "${name}".`);
		const header = [
			`Worker "${m.name}" (role=${m.role}, state=${m.killed ? "killed" : m.state}, model=${m.model || "(default)"}, steps=${m.steps || 0})`,
			m.activity ? `Current activity: ${m.activity}` : "",
			m.last_error ? `Last error: ${m.last_error}` : "",
			m.forked_from ? `Forked from: ${m.forked_from}` : "",
			m.worktree_path ? `Worktree: ${m.worktree_path}` : "",
		].filter(Boolean).join("\n");
		if (m.transcript && existsSync(m.transcript)) {
			const all = readFileSync(m.transcript, "utf8").split(/\r?\n/);
			const tail = all.slice(-Math.max(10, Math.min(Number(lines) || 60, 400))).join("\n");
			return `${header}\nTranscript (${m.transcript}):\n${tail}`;
		}
		const posts = this.board.posts.filter((p) => p.agent === name || mentions(p.text, name)).slice(-20);
		return `${header}\nRecent board posts:\n${formatPosts(posts)}`;
	}

	async addWorkers({ name, brief, role = "worker", fork, model, workspace = "inherit", channels = [], n, tasks, addedBy = "coordinator" }) {
		if (!brief || !String(brief).trim()) throw new Error("brief is required for swarm add.");
		const roleSpec = resolveRoleSpec(role, this.cwd);
		const forkSource = fork ? String(fork).trim() : "";
		const forkContext = forkSource ? this._extractForkContext(forkSource) : "";
		const slices = Array.isArray(tasks) && tasks.length
			? tasks.map((t, i) => ({ name: `${name}-${i + 1}`, brief: `${brief}\n\nAssigned slice:\n${t}` }))
			: (Number(n) > 1
				? Array.from({ length: Number(n) }, (_, i) => ({ name: `${name}-${i + 1}`, brief }))
				: [{ name, brief }]);

		const added = [];
		for (const slice of slices) {
			const wName = validateWorkerName(slice.name);
			let wt = null;
			let workCwd = this.cwd;
			let wsMode = workspace || "inherit";
			if ((wsMode === "share" || wsMode === "branch") && !roleSpec.readOnlyWriteGuard) {
				try {
					wt = createGitWorktree(this.cwd, wName);
					workCwd = wt.dir;
				} catch (e) {
					wsMode = "inherit";
					wt = null;
					this.board.post("coordinator", `[note] worktree unavailable for ${wName} (${e.message}); falling back to inherit.`);
				}
			} else if (roleSpec.readOnlyWriteGuard) {
				wsMode = "inherit";
			}
			const transcriptFile = join(this.board.dir, "workers", `${wName}.md`);
			const member = this.board.addMember({
				name: wName,
				role: roleSpec.role,
				model: model || roleSpec.defaultModel || "",
				workspace: wsMode,
				worktree_path: wt?.dir ?? "",
				repo_root: wt?.repoRoot ?? "",
				channels,
				added_by: addedBy,
				forked_from: forkSource,
				transcript: transcriptFile,
			});
			const workerObj = {
				name: wName,
				roleSpec,
				forkContext,
				transcriptFile,
				cwd: workCwd,
				worktree: wt,
				session: null,
				runner: null,
				controller: new AbortController(),
				running: false,
				pendingWake: false,
				started: false,
			};
			this.workers.set(wName, workerObj);
			// Post public brief on board, advancing cursor past startup chatter and waking the worker
			const postCh = channels[0] || MAIN_CHANNEL;
			const metaTag = [
				roleSpec.role !== "worker" ? `[role:${roleSpec.role}]` : "",
				forkSource ? `[fork:${forkSource}]` : "",
			].filter(Boolean).join(" ");
			const entry = this.board.post(addedBy, `@${wName}${metaTag ? ` ${metaTag}` : ""} ${slice.brief}`, { channel: postCh });
			member.last_read_seq = entry.seq;
			this.board.saveRoster();
			this._notifyWaiters(entry);
			this._wakeWorker(wName, slice.brief, entry.seq);
			added.push({ name: wName, role: roleSpec.role, seq: entry.seq, workspace: wt?.dir || wsMode, forked_from: forkSource });
		}
		this._emitUpdate();
		return added;
	}

	async _ensureWorkerRunner(workerObj, member) {
		if (workerObj.runner) return workerObj.runner;
		if (this.deps.createWorkerRunner) {
			workerObj.runner = await this.deps.createWorkerRunner({
				name: workerObj.name,
				member,
				roleSpec: workerObj.roleSpec,
				forkContext: workerObj.forkContext,
				board: this.board,
				runtime: this,
				cwd: workerObj.cwd,
			});
			return workerObj.runner;
		}
		if (!this.cfg.openAgentSession) throw new Error("Subagents are disabled; enable subagents to run /swarm.");
		const wsNote = workerObj.worktree
			? `You have an isolated git worktree at ${workerObj.cwd}. Commit your verified edits there before reporting [done].`
			: `You share the working directory ${workerObj.cwd}. Touch ONLY the files you own.`;
		const extFactory = (p) => this._registerBoardTools(p, workerObj.name);
		const extraExtensions = [
			...(workerObj.roleSpec?.readOnlyWriteGuard ? [{ name: "ferry-swarm-verifier-guard", factory: verifierGuard(workerObj.name) }] : []),
			{ name: "ferry-swarm-worker", factory: extFactory },
		];
		const session = await this.cfg.openAgentSession({
			agent: workerObj.roleSpec?.agent ?? "general",
			label: `swarm:${workerObj.name}(${member.role})`,
			ctx: this.ctx,
			cwd: workerObj.cwd,
			extraExtensions,
			extraTools: SWARM_TOOLS,
			toolsOverride: workerObj.roleSpec?.toolsOverride,
			modelOverride: member.model || undefined,
			rolePrompt: workerInstructions(workerObj.name, member.added_by, wsNote, workerObj.roleSpec?.extraPrompt),
			disableBudgetGuard: true,
		});
		const transcript = createTranscript(workerObj.transcriptFile, `Swarm worker ${workerObj.name} (${member.role})`);
		const unsubscribe = session.subscribe?.((ev) => {
			if (ev.type === "tool_execution_start") {
				member.steps = (member.steps || 0) + 1;
				member.activity = shortActivity(ev.toolName, ev.args);
				transcript.toolCall(ev.toolName, ev.args);
				this._emitUpdate();
			} else if (ev.type === "tool_execution_end") {
				transcript.toolResult(ev.toolName, textOfContent(ev.result?.content), ev.isError);
			} else if (ev.type === "message_end" && ev.message?.role === "assistant") {
				transcript.assistant(textOfContent(ev.message.content));
			}
		});
		workerObj.session = session;
		workerObj.runner = {
			prompt: async (msg, sig) => {
				transcript.task(msg);
				const stop = () => session.abort().catch(() => {});
				sig.addEventListener("abort", stop, { once: true });
				try {
					const left = await promptWithRecovery(session, msg, { aborted: () => sig.aborted });
					if (left && !sig.aborted) {
						this._recordWorkerError(workerObj.name, member, left, transcript);
					}
				} finally {
					sig.removeEventListener("abort", stop);
				}
			},
			setModel: async (modelId) => {
				const found = findFerryModel(this.ctx?.modelRegistry, String(modelId).replace(/^[^/]*\//, ""));
				if (!found) throw new Error(`Unknown model "${modelId}"`);
				await session.setModel?.(found);
			},
			dispose: () => {
				try { unsubscribe?.(); } catch {}
				session.dispose();
			},
		};
		return workerObj.runner;
	}

	_recordWorkerError(name, member, errText, transcript = null) {
		const msg = String(errText ?? "unknown error").trim();
		member.last_error = msg.slice(0, 200);
		this.board.saveRoster();
		transcript?.error(msg);
		if (QUOTA_RE.test(msg)) {
			this.post(
				name,
				`@coordinator [quota] ${name} hit rate/quota limit (${msg.slice(0, 160)}). ` +
					`Switch model via swarm{action:"model", name:"${name}", model:"..."}.`,
			);
		} else {
			this.post(name, `@${member.added_by} [error] ${msg.slice(0, 300)}`);
		}
	}

	_wakeWorker(name, initialBrief = null, initialSeq = 0) {
		const w = this.workers.get(name);
		const m = this.board.members[name];
		if (!w || !m || m.killed || this.disposed) return;
		if (w.running) {
			w.pendingWake = true;
			return;
		}
		w.running = true;
		w.pendingWake = false;
		m.state = "working";
		m.last_error = "";
		this.board.saveRoster();
		this._emitUpdate();

		const limit = Math.max(1, Number(this.cfg.maxParallel) || 3);
		(async () => {
			try {
				await withSlot(limit, async () => {
					if (m.killed || this.disposed) return;
					const runner = await this._ensureWorkerRunner(w, m);
					let promptText;
					if (!w.started && initialBrief) {
						w.started = true;
						const forkPrefix = w.forkContext ? `${w.forkContext}\n\n` : "";
						promptText = `${forkPrefix}Your assignment (#${initialSeq}):\n\n${initialBrief}\n\n` +
							`Use \`post_message\` to coordinate and post \`@${m.added_by} [done] ...\` when finished.`;
					} else {
						const unread = this.board.read(name, { since: m.last_read_seq, limit: 50 });
						if (!unread.posts.length) return;
						promptText = `New swarm board posts (head #${unread.head}):\n\n${formatPosts(unread.posts)}\n\n` +
							`Respond on the board via \`post_message\` if action is needed, otherwise park.`;
					}
					await runner.prompt(promptText, w.controller.signal);
				});
			} catch (e) {
				if (!m.killed && !this.disposed) {
					this._recordWorkerError(name, m, e?.message ?? e);
				}
			} finally {
				w.running = false;
				if (!m.killed) {
					m.state = "waiting";
					m.activity = "";
					this.board.saveRoster();
				}
				this._emitUpdate();
				if (w.pendingWake && !m.killed && !this.disposed) {
					w.pendingWake = false;
					this._wakeWorker(name);
				} else {
					this._checkStall();
				}
			}
		})();
	}

	async switchModel(targetName, modelId, actor = "coordinator") {
		const m = this.board.members[targetName];
		if (!m || m.killed) throw new Error(`Unknown or killed member "${targetName}".`);
		if (actor !== "coordinator" && actor !== targetName && m.added_by !== actor) {
			throw new Error(`${actor} may only switch the model of itself or helpers it added.`);
		}
		if (m.state === "working") throw new Error(`Member "${targetName}" is currently working; wait until it is waiting.`);
		const w = this.workers.get(targetName);
		if (w?.runner?.setModel) await w.runner.setModel(modelId);
		m.model = modelId;
		this.board.saveRoster();
		this._emitUpdate();
		this._wakeWorker(targetName);
		return m;
	}

	kill(targetName, actor = "coordinator") {
		const targets = this.board.members[targetName]
			? [targetName]
			: Object.keys(this.board.members).filter((n) => n.startsWith(`${targetName}-`) && !this.board.members[n].killed);
		if (!targets.length) throw new Error(`No live worker named "${targetName}".`);
		const killed = [];
		for (const name of targets) {
			const m = this.board.members[name];
			if (name === "coordinator") throw new Error("Cannot kill coordinator.");
			if (actor !== "coordinator" && m.added_by !== actor) {
				throw new Error(`${actor} may only kill helpers it added (cannot kill ${name}).`);
			}
			m.killed = true;
			m.state = "killed";
			const w = this.workers.get(name);
			if (w) {
				w.pendingWake = false;
				try { w.controller.abort(); } catch {}
				try { w.runner?.dispose?.(); } catch {}
				if (w.worktree) removeGitWorktree(w.worktree.repoRoot, w.worktree.dir);
				this.workers.delete(name);
			}
			killed.push(name);
		}
		this.board.saveRoster();
		this._emitUpdate();
		this._checkStall();
		return killed;
	}

	dispose() {
		this.disposed = true;
		for (const w of [...this.waiters]) {
			this.waiters.delete(w);
			w.resolve({ wokenBy: null, stall: false, aborted: true });
		}
		for (const name of [...this.workers.keys()]) {
			try { this.kill(name, "coordinator"); } catch {}
		}
	}

	/** Register the 4 board tools bound to a specific member (`coordinator` or a worker). */
	_registerBoardTools(p, actorName) {
		p.registerTool({
			name: "post_message",
			label: "Board Post",
			description: "Post a message to the shared swarm board. Mention peers by @name, @prefix, @all, or @#channel to wake them.",
			promptSnippet: "Post a message to the swarm board",
			parameters: Type.Object({
				text: Type.String({ description: "Message text (include @name to wake who should act next)" }),
				channel: Type.Optional(Type.String({ description: "Optional channel name (default: main or your first channel)" })),
			}),
			execute: async (_id, params) => {
				const entry = this.post(actorName, params.text, { channel: params.channel });
				return { content: [{ type: "text", text: `Posted #${entry.seq}${entry.channel ? ` in #${entry.channel}` : ""}.` }], details: entry };
			},
		});

		p.registerTool({
			name: "read_board",
			label: "Read Board",
			description: "Read posts from the swarm board since a sequence number, or inspect member status.",
			promptSnippet: "Read swarm board posts or member status",
			parameters: Type.Object({
				since: Type.Optional(Type.Number({ description: "Return posts with seq > since (default 0)" })),
				limit: Type.Optional(Type.Number({ description: "Max posts to return (default 50)" })),
				channel: Type.Optional(Type.String({ description: "Channel name, '*' for all, or omit for your view" })),
				status: Type.Optional(Type.Boolean({ description: "true: return the live member status table instead of posts" })),
			}),
			execute: async (_id, params) => {
				if (params.status) {
					return { content: [{ type: "text", text: formatStatus(this.board) }], details: { head: this.board.head } };
				}
				const r = this.board.read(actorName, { since: params.since ?? 0, limit: params.limit ?? 50, channel: params.channel });
				const more = r.more ? `\n(more posts remain; call read_board with since=${r.posts[r.posts.length - 1]?.seq ?? 0})` : "";
				return {
					content: [{ type: "text", text: `Board head #${r.head}:\n${formatPosts(r.posts)}${more}` }],
					details: { head: r.head, count: r.posts.length },
				};
			},
		});

		p.registerTool({
			name: "swarm_wait",
			label: "Swarm Wait",
			description: "Sleep at zero cost until a matching board post arrives (or the swarm stalls).",
			promptSnippet: "Wait for new swarm board posts",
			parameters: Type.Object({
				since: Type.Optional(Type.Number({ description: "Highest #seq you have actually read" })),
				mentions_only: Type.Optional(Type.Boolean({ description: "true (default): wake only when mentioned; false: wake on any visible post" })),
			}),
			execute: async (_id, params, signal) => {
				// For a worker, calling swarm_wait records wake_mode and ends its turn cleanly so it parks at zero cost!
				if (actorName !== "coordinator") {
					const m = this.board.members[actorName];
					if (m) {
						m.wake_mode = params.mentions_only === false ? "anything" : "mentions";
						m.wait_since = params.since ?? m.last_read_seq;
						this.board.saveRoster();
					}
					return {
						content: [{ type: "text", text: `Parked (${params.mentions_only === false ? "any post" : "@mentions only"} after #${params.since ?? m?.last_read_seq ?? 0}). Stop this turn now; you will wake automatically when addressed.` }],
						details: { parked: true },
					};
				}
				const res = await this.waitForBoard("coordinator", {
					since: params.since,
					mentionsOnly: params.mentions_only !== false,
					signal,
				});
				const prefix = res.stall ? `[stall] ${res.note}\n` : res.timedOut ? "[timeout] No matching post arrived yet.\n" : "";
				return {
					content: [{ type: "text", text: `${prefix}Board head #${this.board.head}:\n${formatPosts(res.posts)}` }],
					details: { head: this.board.head, stall: Boolean(res.stall), count: res.posts.length },
				};
			},
		});

		p.registerTool({
			name: "swarm",
			label: "Swarm",
			description: "Manage the swarm: title, add workers (with role: worker|author|verifier|explorer|researcher|<custom>, optional fork from coordinator or a member, workspace:'share' git worktree, n/tasks sharding, channels), status, inspect, models, model switch, kill, or channel ops.",
			promptSnippet: "Manage swarm workers, roles, channels, and status",
			parameters: Type.Object({
				action: StringEnum(["title", "add", "status", "inspect", "models", "model", "kill", "channel"]),
				title: Type.Optional(Type.String({ description: "For title: short name for the swarm" })),
				name: Type.Optional(Type.String({ description: "Worker name (or base name with n/tasks)" })),
				brief: Type.Optional(Type.String({ description: "For add: self-contained public assignment posted on the board" })),
				role: Type.Optional(Type.String({ description: "For add: worker|author (default), verifier (read+test only, cannot edit files), explorer, researcher, or custom .ferry/agents/*.md name" })),
				fork: Type.Optional(Type.String({ description: "For add: carry warm context snapshot from 'coordinator' or an existing worker name" })),
				model: Type.Optional(Type.String({ description: "Optional model id for add/model" })),
				workspace: Type.Optional(StringEnum(["inherit", "share", "branch"])),
				n: Type.Optional(Type.Number({ description: "For add: spawn n homogeneous copies (<name>-1..n)" })),
				tasks: Type.Optional(Type.Array(Type.String(), { description: "For add: per-worker slices (<name>-1..k)" })),
				channels: Type.Optional(Type.Array(Type.String(), { description: "For add: channels to subscribe to" })),
				op: Type.Optional(StringEnum(["create", "list", "subscribe", "unsubscribe", "archive"])),
				channel: Type.Optional(Type.String({ description: "For channel ops: channel name" })),
				topic: Type.Optional(Type.String({ description: "For channel create: short topic" })),
				lines: Type.Optional(Type.Number({ description: "For inspect: tail lines from worker transcript (default 60)" })),
			}),
			execute: async (_id, params) => {
				if (params.action === "title") {
					if (actorName !== "coordinator") throw new Error("Only coordinator may set the swarm title.");
					this.board.setTitle(params.title || "");
					this._emitUpdate();
					return { content: [{ type: "text", text: `Swarm titled "${this.board.title}".` }], details: { title: this.board.title } };
				}
				if (params.action === "status") {
					return { content: [{ type: "text", text: formatStatus(this.board) }], details: { head: this.board.head } };
				}
				if (params.action === "inspect") {
					if (!params.name) throw new Error("name is required for swarm inspect.");
					return { content: [{ type: "text", text: this.inspectWorker(params.name, params.lines) }], details: { name: params.name } };
				}
				if (params.action === "models") {
					const list = (this.ctx?.modelRegistry?.getAvailable?.() ?? []).map((m) => `${m.provider}/${m.id}`);
					return { content: [{ type: "text", text: list.length ? `Available models:\n- ${list.join("\n- ")}` : "Using current session model." }], details: { models: list } };
				}
				if (params.action === "add") {
					const added = await this.addWorkers({
						name: params.name,
						brief: params.brief,
						role: params.role || "worker",
						fork: params.fork,
						model: params.model,
						workspace: params.workspace || "inherit",
						channels: params.channels || [],
						n: params.n,
						tasks: params.tasks,
						addedBy: actorName,
					});
					const summary = added.map((a) => `@${a.name} (${a.role}, #${a.seq}, ws=${a.workspace}${a.forked_from ? `, fork=${a.forked_from}` : ""})`).join(", ");
					return { content: [{ type: "text", text: `Added ${added.length} worker(s): ${summary}` }], details: { added } };
				}
				if (params.action === "model") {
					const target = params.name || actorName;
					const m = await this.switchModel(target, params.model || "", actorName);
					return { content: [{ type: "text", text: `Switched ${m.name} to model "${m.model}".` }], details: { name: m.name, model: m.model } };
				}
				if (params.action === "kill") {
					const killed = this.kill(params.name, actorName);
					return { content: [{ type: "text", text: `Killed ${killed.join(", ")} (isolated workspaces removed).` }], details: { killed } };
				}
				if (params.action === "channel") {
					const op = params.op || "list";
					if (op === "list") {
						const entries = Object.entries(this.board.channels);
						const text = entries.length
							? entries.map(([c, info]) => `  #${c}${info.archived ? " (archived)" : ""}: ${info.topic}`).join("\n")
							: "(only #main exists)";
						return { content: [{ type: "text", text }], details: { channels: this.board.channels } };
					}
					if (op === "create") {
						const e = this.board.createChannel(params.channel, params.topic, actorName);
						return { content: [{ type: "text", text: `Created #${params.channel} (#${e.seq}).` }], details: e };
					}
					if (op === "archive") {
						const e = this.board.archiveChannel(params.channel, actorName);
						return { content: [{ type: "text", text: `Archived #${params.channel} (#${e.seq}).` }], details: e };
					}
					if (op === "subscribe") {
						const e = this.board.subscribe(params.channel, params.name || actorName, actorName);
						return { content: [{ type: "text", text: `Subscribed ${params.name || actorName} to #${params.channel} (#${e.seq}).` }], details: e };
					}
					if (op === "unsubscribe") {
						const e = this.board.unsubscribe(params.channel, params.name || actorName, actorName);
						return { content: [{ type: "text", text: `Unsubscribed ${params.name || actorName} from #${params.channel} (#${e.seq}).` }], details: e };
					}
				}
				throw new Error(`Unknown swarm action "${params.action}".`);
			},
		});
	}
}

const tell = (ctx, text) => (ctx.hasUI ? ctx.ui.notify(text, "info") : process.stdout.write(`${text}\n`));

export function createSwarm(cfg) {
	return (pi) => {
		cleanOldFiles(SWARMS_DIR);
		let active = null;
		let currentCtx = null;

		const setToolsActive = (on) => {
			try {
				const cur = pi.getActiveTools();
				const next = on
					? [...new Set([...cur, ...SWARM_TOOLS])]
					: cur.filter((t) => !SWARM_TOOLS.includes(t));
				pi.setActiveTools(next);
			} catch {
				// ignore if pi runtime does not expose active tools yet
			}
		};

		const drawWidget = (ctx) => {
			if (!ctx?.hasUI) return;
			if (!active) return ctx.ui.setWidget("ferry-swarm", undefined);
			const rows = active.board.statusRows().filter((r) => r.role !== "coordinator" && r.state !== "killed");
			const working = rows.filter((r) => r.state === "working").length;
			const waiting = rows.filter((r) => r.state === "waiting").length;
			const title = active.board.title || active.board.id;
			const line = `Swarm: ${title}  |  #${active.board.head}  |  ${working} working, ${waiting} waiting` +
				(rows.length ? `  [${rows.map((r) => `${r.name}${r.role !== "worker" ? `(${r.role})` : ""}:${r.state === "working" ? "●" : "○"}${r.steps ? `#${r.steps}` : ""}`).join(" ")}]` : "");
			ctx.ui.setWidget("ferry-swarm", [line]);
		};

		const ensureRuntime = (ctx) => {
			if (active) return active;
			active = new SwarmRuntime(cfg, {
				cwd: ctx?.cwd ?? process.cwd(),
				ctx,
				pi,
				onUpdate: () => drawWidget(currentCtx ?? ctx),
			});
			setToolsActive(true);
			drawWidget(ctx);
			return active;
		};

		const stopRuntime = (ctx) => {
			if (!active) return;
			active.dispose();
			active = null;
			setToolsActive(false);
			drawWidget(ctx);
		};

		// Register coordinator-facing tools once; keep them hidden outside /swarm (zero normal-turn overhead).
		const proxy = (toolName) => async (id, params, signal, onUpdate, ctx) => {
			currentCtx = ctx;
			const rt = ensureRuntime(ctx);
			// Delegate through a tiny ephemeral tool registry bound to `rt`
			if (!rt._coordTools) {
				rt._coordTools = new Map();
				rt._registerBoardTools({ registerTool: (t) => rt._coordTools.set(t.name, t) }, "coordinator");
			}
			return rt._coordTools.get(toolName).execute(id, params, signal, onUpdate, ctx);
		};

		// Borrow exact schemas by registering against a lightweight stub descriptor
		const specs = [];
		SwarmRuntime.prototype._registerBoardTools.call(
			{ post() {}, waitForBoard() {}, addWorkers() {}, switchModel() {}, kill() {}, board: { head: 0 } },
			{ registerTool: (t) => specs.push(t) },
			"coordinator",
		);
		for (const s of specs) {
			pi.registerTool({ ...s, execute: proxy(s.name) });
		}

		// Expose helper on cfg so teamwork.mjs can activate swarm cleanly for a milestone.
		cfg.swarmControl = {
			activate: (ctx) => ensureRuntime(ctx),
			stop: (ctx) => stopRuntime(ctx),
			status: () => (active ? formatStatus(active.board) : "No active swarm."),
		};

		pi.on("session_start", (_ev, ctx) => {
			currentCtx = ctx;
			if (!active) setToolsActive(false);
		});

		pi.on("session_shutdown", (_ev, ctx) => stopRuntime(ctx));

		pi.registerCommand("swarm", {
			description: "Run a multi-agent swarm (/swarm <task> | status | board [N] | inspect <worker> [N] | stop)",
			handler: async (raw, ctx) => {
				currentCtx = ctx;
				const text = String(raw ?? "").trim();
				if (!text || /^status$/i.test(text)) {
					return tell(ctx, active ? formatStatus(active.board) : "No active swarm. Start one with: /swarm <task description>");
				}
				if (/^board(?:\s+\d+)?$/i.test(text)) {
					if (!active) return tell(ctx, "No active swarm.");
					const n = Number(text.split(/\s+/)[1]) || 20;
					const posts = active.board.posts.slice(-n);
					return tell(ctx, `Swarm board (${active.board.boardFile}, head #${active.board.head}):\n${formatPosts(posts)}`);
				}
				if (/^inspect\s+\S+(?:\s+\d+)?$/i.test(text)) {
					if (!active) return tell(ctx, "No active swarm.");
					const [, wName, nStr] = text.split(/\s+/);
					try {
						return tell(ctx, active.inspectWorker(wName, Number(nStr) || 60));
					} catch (e) {
						return tell(ctx, String(e?.message ?? e));
					}
				}
				if (/^(stop|kill)$/i.test(text)) {
					if (!active) return tell(ctx, "No active swarm.");
					const dir = active.board.dir;
					stopRuntime(ctx);
					return tell(ctx, `Swarm stopped (board preserved at ${dir}).`);
				}
				ensureRuntime(ctx);
				pi.sendUserMessage(
					`Start a /swarm for this task. First read the swarm coordinator skill (${SWARM_SKILL}), then name the swarm, ` +
					`split independent work cleanly across right-sized named workers via \`swarm\` (with roles like author/verifier/explorer/researcher and optional fork), coordinate via \`post_message\` / \`swarm_wait\` / \`read_board\`, ` +
					`integrate and verify, then kill finished workers and post a closing \`[done]\` line.\n\nTask:\n${text}`,
				);
			},
		});
	};
}

// Explicit, account-scoped skill sync (global ~/.ferry/skills by default, or per-project .ferry/skills).
// File bytes never enter model tool results.
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { lstat as lstatAsync, readFile as readFileAsync, readdir as readdirAsync, realpath as realpathAsync } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { FERRY_HOME, chunkSize, serverHeaders } from "./config.mjs";
import { createUploader } from "./upload.mjs";
import { gatewayPage } from "./gateway.mjs";
import { multiSelectDialog, patchUISelect, runWithProgress } from "./dialog.mjs";

const MAX_FILE = 16 * 1024 * 1024;
const MAX_FILES = 2048;
const MAX_BUNDLE = 96 * 1024 * 1024;
export const GLOBAL_PROJECT_NAME = "全局 Skill 库";
const GLOBAL_NAMES = new Set([GLOBAL_PROJECT_NAME, "_global"]);
const BUILTIN_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "skills");
const EXCLUDED = new Set([".git", "node_modules", "__pycache__", ".ds_store", "thumbs.db", "desktop.ini",
	".env", "credentials.json", "secrets.json", ".ssh", ".aws", ".npmrc", ".netrc", "id_rsa", "id_ed25519",
	"local.md", "local.json", ".local"]);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
	? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
const jsonHash = (value) => hash(JSON.stringify(canonical(value)));
const id = () => randomUUID().replaceAll("-", "");
const excluded = (name) => EXCLUDED.has(name.toLowerCase()) || name.startsWith("~$")
	|| /^\.env\./i.test(name) || /\.(pem|key|pyc|pyo)$/i.test(name) || /\.local\.(md|json|ya?ml|py|txt)$/i.test(name);

export const isGlobalProject = (project) => Boolean(project && GLOBAL_NAMES.has(project.name));

const fmtBytes = (n) => n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB`
	: n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;

/** Human-readable summary of a skill directory's files (proving scripts, references, templates, etc. are bundled). */
export function summarizeSkillFiles(files = [], basePath = "") {
	const prefix = basePath ? `${basePath.replace(/\/$/, "")}/` : "";
	let totalBytes = 0;
	const topFiles = [];
	const groups = new Map();
	for (const f of files) {
		totalBytes += f.bytes ?? 0;
		const rel = prefix && f.path.startsWith(prefix) ? f.path.slice(prefix.length) : f.path;
		const slash = rel.indexOf("/");
		if (slash === -1) topFiles.push(rel);
		else {
			const dir = `${rel.slice(0, slash)}/`;
			groups.set(dir, (groups.get(dir) ?? 0) + 1);
		}
	}
	topFiles.sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)));
	const parts = [...topFiles, ...[...groups.entries()].map(([dir, n]) => `${dir}×${n}`)];
	const shown = parts.length <= 5 ? parts.join(", ") : `${parts.slice(0, 5).join(", ")}, +${parts.length - 5} 项`;
	return `${files.length} 个文件, ${fmtBytes(totalBytes)}${shown ? ` (${shown})` : ""}`;
}

export function builtinSkillNames() {
	if (!existsSync(BUILTIN_SKILLS_DIR)) return [];
	return readdirSync(BUILTIN_SKILLS_DIR).sort().filter((name) => existsSync(join(BUILTIN_SKILLS_DIR, name, "SKILL.md")));
}

/** Return a first-time setup hint from SKILL.md frontmatter (`metadata.onboarding`) when this machine has no local KB index yet. */
export function extractSkillOnboarding(skillDir, ferryHome = FERRY_HOME) {
	try {
		const mdPath = join(skillDir, "SKILL.md");
		if (!existsSync(mdPath)) return null;
		if (existsSync(join(ferryHome, "local.md")) || existsSync(join(skillDir, "references", "local.md"))
			|| existsSync(join(skillDir, "local.md"))) {
			return null;
		}
		const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(mdPath, "utf8"))?.[1];
		if (!fm) return null;
		const m = /^\s*onboarding:\s*(.+)$/m.exec(fm);
		if (!m) return null;
		const raw = m[1].trim().replace(/^(['"])([\s\S]*)\1$/, "$2").trim();
		return raw || null;
	} catch {
		return null;
	}
}

export function resourcePath(path) {
	if (typeof path !== "string" || !path || path.length > 240 || path.split("/").some((p) => !p || p === "." || p === ".."
		|| /[\\:*?"<>|\x00-\x1f]/.test(p) || /[ .]$/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p) || excluded(p))) {
		throw new Error("Choose a portable project-relative resource path without credentials or generated files.");
	}
	return path;
}

export function resourceKind(path) {
	resourcePath(path);
	if (/^\.(ferry|claude)\/skills\/[^/]+$/.test(path)) return "skill";
	if (/^\.(ferry|claude)\/agents\/[^/]+\.md$/.test(path)) return "agent";
	if (path === ".ferry/hooks.json") return "hooks";
	if (["AGENTS.md", "CLAUDE.md"].includes(path.split("/").at(-1))) return "rule";
	throw new Error("Select a skill directory, agent definition, AGENTS.md, CLAUDE.md or .ferry/hooks.json.");
}

export function projectRoot(cwd) {
	let p = resolve(cwd);
	for (;;) {
		if (existsSync(join(p, ".git"))) return p;
		if (dirname(p) === p) return resolve(cwd);
		p = dirname(p);
	}
}

// Check every existing component, including Windows junctions and case-insensitive collisions.
export function checkedFile(root, path) {
	resourcePath(path);
	let at = resolve(root);
	if (existsSync(at) && lstatSync(at).isSymbolicLink()) throw new Error("Use a real project directory, not a symlink.");
	for (const component of path.split("/")) {
		if (existsSync(at) && lstatSync(at).isDirectory()) {
			const collision = readdirSync(at).find((name) => name.toLowerCase() === component.toLowerCase() && name !== component);
			if (collision) throw new Error(`Case-conflicting path: ${path}`);
		}
		at = join(at, component);
		try {
			if (lstatSync(at).isSymbolicLink()) throw new Error(`Symlinks cannot be synced: ${path}`);
		} catch (e) {
			if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
		}
	}
	return at;
}

export function collectResource(root, path, source = null) {
	const kind = resourceKind(path);
	const start = source ? realpathSync(source) : checkedFile(root, path);
	if (source && lstatSync(source).isSymbolicLink()) throw new Error("A resource source cannot be a symlink.");
	const files = [];
	const skipped = [];
	function visit(file, name, depth) {
		if (depth > 24) throw new Error("Resource directory is too deep.");
		const s = lstatSync(file);
		if (s.isSymbolicLink()) throw new Error(`Symlinks cannot be synced: ${name}`);
		if (s.isDirectory()) {
			for (const child of readdirSync(file).sort()) {
				if (excluded(child)) { skipped.push(`${name}/${child}`); continue; }
				visit(join(file, child), `${name}/${child}`, depth + 1);
			}
		} else {
			resourcePath(name);
			if (!s.isFile() || s.size > MAX_FILE) throw new Error(`Only regular files up to 16 MiB can be synced: ${name}`);
			const bytes = readFileSync(file);
			files.push({ path: name, data: bytes.toString("base64"), sha256: hash(bytes), executable: !!(s.mode & 0o111), bytes: bytes.length });
			if (files.length > MAX_FILES) throw new Error(`A resource can contain at most ${MAX_FILES} files.`);
		}
	}
	visit(start, path, 0);
	if (kind === "skill" && !files.some((f) => f.path === path + "/SKILL.md")) throw new Error("A skill needs SKILL.md.");
	if (kind !== "skill" && (files.length !== 1 || files[0].path !== path)) throw new Error("This resource must be a single file.");
	// UTF-8 ordering agrees with the Server's Unicode ordering, including astral characters.
	files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
	const meta = files.map(({ path, sha256, executable }) => ({ path, sha256, executable }));
	const result = { path, kind, files, hash: jsonHash(meta) };
	if (Buffer.byteLength(JSON.stringify(result)) > MAX_BUNDLE) throw new Error("Resource bundle exceeds 96 MiB.");
	return { resource: result, skipped };
}

const yieldTick = () => new Promise((r) => setImmediate(r));

function estimatedBundleBytes(path, files) {
	let encoded = path.length + 128;
	for (const f of files) encoded += f.path.length + 128 + 4 * Math.ceil((f.bytes ?? 0) / 3);
	return encoded;
}

/** Non-blocking metadata-only scan: computes sha256 without pre-encoding 20+ MB base64 strings or freezing the TUI. */
export async function collectResourceMetaAsync(root, path, source = null, { signal } = {}) {
	const kind = resourceKind(path);
	const start = source ? await realpathAsync(source) : checkedFile(root, path);
	if (source && (await lstatAsync(source)).isSymbolicLink()) throw new Error("A resource source cannot be a symlink.");
	const files = [];
	const skipped = [];
	const emptyDirs = [];
	const filePaths = new Map();
	async function visit(file, name, depth) {
		if (signal?.aborted) throw signal.reason ?? new Error("已取消同步");
		if (depth > 24) throw new Error("Resource directory is too deep.");
		const s = await lstatAsync(file);
		if (s.isSymbolicLink()) throw new Error(`Symlinks cannot be synced: ${name}`);
		if (s.isDirectory()) {
			const children = (await readdirAsync(file)).sort();
			let nonEmpty = false;
			for (const child of children) {
				if (excluded(child)) { skipped.push(`${name}/${child}`); nonEmpty = true; continue; }
				if (await visit(join(file, child), `${name}/${child}`, depth + 1)) nonEmpty = true;
			}
			if (!nonEmpty && depth > 0) emptyDirs.push(name);
			return nonEmpty;
		} else {
			resourcePath(name);
			if (!s.isFile() || s.size > MAX_FILE) throw new Error(`Only regular files up to 16 MiB can be synced: ${name}`);
			const bytes = await readFileAsync(file);
			files.push({ path: name, sha256: hash(bytes), executable: !!(s.mode & 0o111), bytes: bytes.length });
			filePaths.set(name, file);
			if (files.length > MAX_FILES) throw new Error(`A resource can contain at most ${MAX_FILES} files.`);
			await yieldTick();
			return true;
		}
	}
	await visit(start, path, 0);
	if (kind === "skill" && !files.some((f) => f.path === path + "/SKILL.md")) throw new Error("A skill needs SKILL.md.");
	if (kind !== "skill" && (files.length !== 1 || files[0].path !== path)) throw new Error("This resource must be a single file.");
	files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
	const meta = files.map(({ path, sha256, executable }) => ({ path, sha256, executable }));
	if (estimatedBundleBytes(path, files) > MAX_BUNDLE) throw new Error("Resource bundle exceeds 96 MiB.");
	return { resource: { path, kind, files, hash: jsonHash(meta) }, skipped, filePaths, emptyDirs };
}

async function collectExistingSkillMetaAsync(installRoot, relPath, canonicalPath, { signal } = {}) {
	const full = checkedFile(installRoot, relPath);
	if (!existsSync(full)) return null;
	if (existsSync(join(full, "SKILL.md"))) {
		const { resource, filePaths, emptyDirs } = await collectResourceMetaAsync(installRoot, canonicalPath, full, { signal });
		return { resource, filePaths, emptyDirs };
	}
	const files = [];
	const emptyDirs = [];
	const filePaths = new Map();
	async function walk(at, logical, depth) {
		if (signal?.aborted) throw signal.reason ?? new Error("已取消同步");
		if (depth > 24) throw new Error("Resource directory is too deep.");
		const s = await lstatAsync(at);
		if (s.isSymbolicLink()) throw new Error(`Symlinks cannot be synced: ${logical}`);
		if (s.isDirectory()) {
			let nonEmpty = false;
			for (const child of (await readdirAsync(at)).sort()) {
				if (excluded(child)) { nonEmpty = true; continue; }
				if (await walk(join(at, child), `${logical}/${child}`, depth + 1)) nonEmpty = true;
			}
			if (!nonEmpty && depth > 0) emptyDirs.push(logical);
			return nonEmpty;
		} else if (s.isFile() && s.size <= MAX_FILE) {
			const bytes = await readFileAsync(at);
			files.push({ path: logical, sha256: hash(bytes), executable: !!(s.mode & 0o111), bytes: bytes.length });
			filePaths.set(logical, at);
			await yieldTick();
			return true;
		}
		return true;
	}
	await walk(full, canonicalPath, 0);
	files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
	return {
		resource: { path: canonicalPath, kind: "skill", files, hash: `incomplete:${jsonHash(files.map((f) => [f.path, f.sha256]))}` },
		filePaths,
		emptyDirs,
	};
}

/** Populate base64 `data` for files in a metadata-only resource, optionally skipping shas already known on server. */
async function materializeResourceAsync(res, filePaths, { omitShas = null, onlyPaths = null, signal } = {}) {
	if (!res) return null;
	const outFiles = [];
	for (const f of res.files ?? []) {
		if (signal?.aborted) throw signal.reason ?? new Error("已取消同步");
		if (onlyPaths && !onlyPaths.has(f.path)) {
			outFiles.push(f);
			continue;
		}
		if (typeof f.data === "string") {
			if (omitShas?.has(f.sha256) && res.kind !== "hooks") {
				const { data: _d, ...rest } = f;
				outFiles.push(rest);
			} else {
				outFiles.push(f);
			}
			continue;
		}
		if (omitShas?.has(f.sha256) && res.kind !== "hooks") {
			outFiles.push({ path: f.path, sha256: f.sha256, executable: !!f.executable, bytes: f.bytes });
			continue;
		}
		const disk = filePaths?.get(f.path);
		if (!disk) throw new Error(`Cannot read local file for sync: ${f.path}`);
		const buf = await readFileAsync(disk);
		outFiles.push({ ...f, data: buf.toString("base64"), bytes: buf.length, sha256: hash(buf) });
		await yieldTick();
	}
	return { ...res, files: outFiles };
}

export function discoverResources(root, cwd = root) {
	const result = [];
	const seenDirs = new Set();
	for (const base of [...new Set([resolve(root), resolve(cwd)])]) {
		const isRoot = base === resolve(root);
		for (const prefix of [".ferry", ".claude"]) {
			const dir = join(base, prefix, "skills");
			if (!existsSync(dir)) continue;
			checkedFile(base, `${prefix}/skills`);
			for (const name of readdirSync(dir).sort()) {
				const full = join(dir, name);
				if (!existsSync(join(full, "SKILL.md"))) continue;
				const key = process.platform === "win32" ? full.toLowerCase() : full;
				if (seenDirs.has(key)) continue;
				seenDirs.add(key);
				const path = isRoot ? `${prefix}/skills/${name}` : `.ferry/skills/${name}`;
				result.push({
					name, path, source: isRoot ? null : full,
					label: isRoot ? path : `cwd:${name}`,
					scope: "project", origin: `当前项目 ${prefix}/skills`,
				});
			}
		}
	}
	const user = join(FERRY_HOME, "skills");
	if (existsSync(user)) for (const name of readdirSync(user).sort()) {
		const full = join(user, name);
		if (existsSync(join(full, "SKILL.md"))) {
			result.push({ name, path: `.ferry/skills/${name}`, source: full, label: `user:${name}`, scope: "global", origin: "全局 ~/.ferry/skills" });
		}
	}
	return result;
}

export function selectResource(root, selector, cwd = root) {
	const all = discoverResources(root, cwd);
	const exact = all.find((r) => r.label === selector);
	if (exact) return exact;
	const matched = all.filter((r) => basename(r.path) === selector || basename(r.path, ".md") === selector);
	if (matched.length === 1) return matched[0];
	if (matched.length > 1) throw new Error(`Ambiguous name. Choose one of: ${matched.map((r) => r.label).join(", ")}`);
	const source = resolve(root, selector);
	if (existsSync(join(source, "SKILL.md"))) {
		const name = basename(source);
		const path = `.ferry/skills/${name}`;
		resourceKind(path);
		return { name, path, source, label: selector, scope: "external", origin: selector };
	}
	const path = selector.replaceAll("\\", "/").replace(/^\.\//, "");
	if (resourceKind(path) === "skill") {
		checkedFile(root, path);
		if (existsSync(join(root, path, "SKILL.md"))) return { name: basename(path), path, source: null, label: path, scope: "project", origin: path };
	}
	throw new Error("Only skills can be synced. Choose a skill directory containing SKILL.md.");
}

export function parseSyncArgs(raw) {
	let rest = String(raw ?? "").trim();
	let revision;
	const revMatch = /(?:^|\s)--revision\s+(\d+)(?=\s|$)/.exec(rest);
	if (revMatch) {
		revision = Number(revMatch[1]);
		rest = `${rest.slice(0, revMatch.index)} ${rest.slice(revMatch.index + revMatch[0].length)}`.trim();
	}
	let flagGlobal = false, flagProject = false, fromProject = false, all = false;
	const tokens = [];
	const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
	for (const m of rest.matchAll(tokenRe)) {
		const quoted = m[1] !== undefined || m[2] !== undefined;
		const val = m[1] ?? m[2] ?? m[3];
		if (!quoted && (val === "--global" || val === "-g")) flagGlobal = true;
		else if (!quoted && (val === "--project" || val === "-p")) flagProject = true;
		else if (!quoted && val === "--from-project") fromProject = true;
		else if (!quoted && val === "--all") all = true;
		else tokens.push(val);
	}
	if (flagGlobal && flagProject) throw new Error("Choose either --global or --project, not both.");
	let action = tokens[0];
	if (action === "push") action = "upload";
	if (action === "browser") action = "web";
	const rawSelectors = tokens.slice(1).flatMap((t) => action === "bind" ? [t] : t.split(",").map((s) => s.trim()).filter(Boolean));
	const selector = tokens.slice(1).join(" ").trim();
	const isInstall = action === "install" || action === "pull";
	return {
		action,
		selector,
		selectors: action === "bind" ? (selector ? [selector] : []) : rawSelectors,
		scope: fromProject ? "project" : isInstall ? undefined : (flagGlobal ? "global" : flagProject ? "project" : undefined),
		target: isInstall ? (flagGlobal ? "global" : flagProject ? "project" : undefined) : undefined,
		all,
		revision,
	};
}

export function changes(local, remote) {
	const a = new Map((local?.files ?? []).map((f) => [f.path, f]));
	const b = new Map((remote?.files ?? []).map((f) => [f.path, f]));
	return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap((path) => {
		const before = a.get(path), after = b.get(path);
		if (before?.sha256 === after?.sha256 && before?.executable === after?.executable) return [];
		return [`${!before ? "+" : !after ? "-" : "~"} ${path} (${before?.bytes ?? 0} → ${after?.bytes ?? 0} bytes)`];
	});
}

export function textDiff(local, remote) {
	const old = new Map((local?.files ?? []).map((f) => [f.path, f]));
	return (remote?.files ?? []).flatMap((file) => {
		const before = old.get(file.path);
		if (before?.sha256 === file.sha256) return [];
		if (typeof file.data !== "string" || (before && typeof before.data !== "string")) return [`${file.path}\nChanged (${before?.bytes ?? 0} → ${file.bytes ?? 0} bytes).`];
		try {
			const decode = (f) => f ? new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(f.data, "base64")) : "";
			const a = decode(before).split(/\r?\n/), b = decode(file).split(/\r?\n/);
			if (a.join("").includes("\0") || b.join("").includes("\0")) return [`${file.path}\nBinary file changed.`];
			let first = 0, lastA = a.length, lastB = b.length;
			while (first < lastA && first < lastB && a[first] === b[first]) first++;
			while (lastA > first && lastB > first && a[lastA - 1] === b[lastB - 1]) { lastA--; lastB--; }
			return [`${file.path}\n@@ line ${first + 1} @@\n` +
				a.slice(first, Math.min(lastA, first + 200)).map((s) => `- ${s}`).join("\n") + "\n" +
				b.slice(first, Math.min(lastB, first + 200)).map((s) => `+ ${s}`).join("\n") +
				(lastA - first > 200 || lastB - first > 200 ? "\n[Preview limited to 200 changed lines per side.]" : "")];
		} catch { return [`${file.path}\nBinary file changed.`]; }
	}).join("\n\n");
}

function splitKeepNewlines(text) {
	if (!text) return [];
	return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function diffHunks(base, target) {
	let pre = 0;
	while (pre < base.length && pre < target.length && base[pre] === target[pre]) pre++;
	let suf = 0;
	while (suf < base.length - pre && suf < target.length - pre
		&& base[base.length - 1 - suf] === target[target.length - 1 - suf]) suf++;
	const a = base.slice(pre, base.length - suf);
	const b = target.slice(pre, target.length - suf);
	if (!a.length && !b.length) return [];
	if (!a.length || !b.length) return [{ start: pre, end: pre + a.length, lines: b }];

	const n = a.length, m = b.length, maxD = Math.min(n + m, 4000);
	const offset = maxD;
	const v = new Int32Array(2 * maxD + 1);
	const trace = [];
	let found = false;
	for (let d = 0; d <= maxD; d++) {
		trace.push(v.slice());
		for (let k = -d; k <= d; k += 2) {
			let x = (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset]))
				? v[k + 1 + offset] : v[k - 1 + offset] + 1;
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) { x++; y++; }
			v[k + offset] = x;
			if (x >= n && y >= m) { found = true; break; }
		}
		if (found) break;
	}
	if (!found) return [{ start: pre, end: pre + n, lines: b }];

	const ops = [];
	let x = n, y = m;
	for (let d = trace.length - 1; d > 0; d--) {
		const prev = trace[d];
		const k = x - y;
		const prevK = (k === -d || (k !== d && prev[k - 1 + offset] < prev[k + 1 + offset])) ? k + 1 : k - 1;
		const prevX = prev[prevK + offset];
		const prevY = prevX - prevK;
		while (x > prevX && y > prevY) { ops.push(["=", x - 1, y - 1]); x--; y--; }
		if (x === prevX) { ops.push(["+", x, y - 1]); y--; }
		else { ops.push(["-", x - 1, y]); x--; }
	}
	while (x > 0 && y > 0) { ops.push(["=", x - 1, y - 1]); x--; y--; }
	ops.reverse();

	const hunks = [];
	let cur = null;
	for (const [op, ax, by] of ops) {
		if (op === "=") {
			if (cur) { hunks.push(cur); cur = null; }
		} else {
			if (!cur) cur = { start: pre + ax, end: pre + ax, lines: [] };
			if (op === "-") cur.end = pre + ax + 1;
			else cur.lines.push(b[by]);
		}
	}
	if (cur) hunks.push(cur);
	return hunks;
}

function hunksOverlap(a, b) {
	if (a.start === a.end && b.start === b.end) return a.start === b.start;
	if (a.start === a.end) return b.start <= a.start && a.start <= b.end;
	if (b.start === b.end) return a.start <= b.start && b.start <= a.end;
	return a.start < b.end && b.start < a.end;
}

function applyHunkCluster(baseLines, spanStart, spanEnd, hunks) {
	const out = [];
	let p = spanStart;
	for (const h of hunks) {
		while (p < h.start) out.push(baseLines[p++]);
		out.push(...h.lines);
		p = h.end;
	}
	while (p < spanEnd) out.push(baseLines[p++]);
	return out;
}

/** Git-style 3-way line merge (diff3). Preserves non-overlapping edits from both sides; marks overlapping edits as conflicts. */
export function mergeText3(baseText, localText, remoteText, { localLabel = "本机", remoteLabel = "服务端" } = {}) {
	if (localText === remoteText) return { clean: true, conflicts: 0, text: localText, localEdits: 0, remoteEdits: 0 };
	const useCrlf = localText.includes("\r\n") && !localText.replaceAll("\r\n", "").includes("\n");
	const norm = (s) => String(s ?? "").replace(/\r\n/g, "\n");
	const baseLines = splitKeepNewlines(norm(baseText));
	const localLines = splitKeepNewlines(norm(localText));
	const remoteLines = splitKeepNewlines(norm(remoteText));
	const lh = diffHunks(baseLines, localLines);
	const rh = diffHunks(baseLines, remoteLines);

	const out = [];
	let pos = 0, li = 0, ri = 0, conflicts = 0, localEdits = 0, remoteEdits = 0;
	const ensureNl = (arr) => {
		if (arr.length && !arr[arr.length - 1].endsWith("\n")) return [...arr.slice(0, -1), `${arr[arr.length - 1]}\n`];
		return arr;
	};
	while (pos < baseLines.length || li < lh.length || ri < rh.length) {
		const nextL = lh[li];
		const nextR = rh[ri];
		const nextStart = Math.min(nextL ? nextL.start : Infinity, nextR ? nextR.start : Infinity);
		if (pos < nextStart && pos < baseLines.length) {
			const end = Math.min(baseLines.length, nextStart);
			for (; pos < end; pos++) out.push(baseLines[pos]);
			continue;
		}
		if (!nextL && !nextR) break;

		// Single-sided non-overlapping hunk.
		if (nextL && (!nextR || (nextL.start < nextR.start && !hunksOverlap(nextL, nextR))
			|| (nextL.start === nextR.start && nextL.start === nextL.end && !hunksOverlap(nextL, nextR)))) {
			out.push(...nextL.lines);
			pos = nextL.end;
			li++;
			localEdits++;
			continue;
		}
		if (nextR && (!nextL || (nextR.start < nextL.start && !hunksOverlap(nextL, nextR))
			|| (nextL.start === nextR.start && nextR.start === nextR.end && !hunksOverlap(nextL, nextR)))) {
			out.push(...nextR.lines);
			pos = nextR.end;
			ri++;
			remoteEdits++;
			continue;
		}

		// Overlapping cluster from both sides: expand transitively.
		const clusterL = [];
		const clusterR = [];
		let spanStart = Math.min(nextL.start, nextR.start);
		let spanEnd = Math.max(nextL.end, nextR.end);
		clusterL.push(lh[li++]);
		clusterR.push(rh[ri++]);
		let grew = true;
		while (grew) {
			grew = false;
			while (li < lh.length && (lh[li].start < spanEnd || (lh[li].start === spanEnd && lh[li].start === lh[li].end))) {
				spanEnd = Math.max(spanEnd, lh[li].end);
				clusterL.push(lh[li++]);
				grew = true;
			}
			while (ri < rh.length && (rh[ri].start < spanEnd || (rh[ri].start === spanEnd && rh[ri].start === rh[ri].end))) {
				spanEnd = Math.max(spanEnd, rh[ri].end);
				clusterR.push(rh[ri++]);
				grew = true;
			}
		}
		const localSlice = applyHunkCluster(baseLines, spanStart, spanEnd, clusterL);
		const remoteSlice = applyHunkCluster(baseLines, spanStart, spanEnd, clusterR);
		if (localSlice.length === remoteSlice.length && localSlice.every((line, i) => line === remoteSlice[i])) {
			out.push(...localSlice);
			localEdits++;
			remoteEdits++;
		} else {
			conflicts++;
			out.push(`<<<<<<< ${localLabel}\n`, ...ensureNl(localSlice), "=======\n", ...ensureNl(remoteSlice), `>>>>>>> ${remoteLabel}\n`);
		}
		pos = spanEnd;
	}
	const joined = out.join("");
	return {
		clean: conflicts === 0,
		conflicts,
		text: useCrlf ? joined.replace(/\n/g, "\r\n") : joined,
		localEdits,
		remoteEdits,
	};
}

const sameFileMeta = (a, b) => Boolean(a && b && a.sha256 === b.sha256 && !!a.executable === !!b.executable);
const decodeUtf8Text = (buf) => {
	try {
		if (!buf || buf.includes(0)) return null;
		return new TextDecoder("utf-8", { fatal: true }).decode(buf);
	} catch { return null; }
};

/**
 * Git-style 3-way merge of a skill directory across (baseMeta, localMeta, remoteMeta).
 * Preserves changes to different files AND non-overlapping line edits in the same UTF-8 text file.
 */
export async function mergeSkill3(baseMeta, localMeta, remoteMeta, { readLocal, fetchRemoteBlob } = {}) {
	const hasBase = Boolean(baseMeta && Array.isArray(baseMeta.files));
	const baseMap = new Map((baseMeta?.files ?? []).map((f) => [f.path, f]));
	const localMap = new Map((localMeta?.files ?? []).map((f) => [f.path, f]));
	const remoteMap = new Map((remoteMeta?.files ?? []).map((f) => [f.path, f]));
	const allPaths = [...new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()])]
		.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

	const files = [];
	const keepLocal = [];
	const takeRemote = [];
	const deleteLocal = [];
	const deleteRemote = [];
	const autoMerged = [];
	const conflicts = [];

	for (const p of allPaths) {
		const B = baseMap.get(p) ?? null;
		const L = localMap.get(p) ?? null;
		const R = remoteMap.get(p) ?? null;

		if (sameFileMeta(L, R)) {
			if (L) files.push(L);
			continue;
		}
		if (!L && !R) continue;

		if (hasBase && (sameFileMeta(L, B) || (!L && !B))) {
			// Only remote changed / added / deleted.
			if (R) { files.push(R); takeRemote.push(p); }
			else { deleteRemote.push(p); }
			continue;
		}
		if (hasBase && (sameFileMeta(R, B) || (!R && !B))) {
			// Only local changed / added / deleted.
			if (L) { files.push(L); keepLocal.push(p); }
			else { deleteLocal.push(p); }
			continue;
		}

		// Both sides changed this path differently, or no common base is known.
		if (!L || !R) {
			conflicts.push({ path: p, kind: hasBase ? "modify-delete" : "no-base", local: L, remote: R });
			if (L) files.push(L);
			continue;
		}
		if (L.sha256 === R.sha256) {
			files.push({ ...L, executable: !!(L.executable || R.executable) });
			continue;
		}

		// Attempt line-level 3-way text merge for UTF-8 files up to 512 KiB.
		const MAX_MERGE_TEXT = 512 * 1024;
		if ((L.bytes ?? 0) <= MAX_MERGE_TEXT && (R.bytes ?? 0) <= MAX_MERGE_TEXT && (!B || (B.bytes ?? 0) <= MAX_MERGE_TEXT)
			&& readLocal && fetchRemoteBlob) {
			const [localBuf, remoteBuf, baseBuf] = await Promise.all([
				readLocal(L),
				fetchRemoteBlob(R.sha256),
				B ? fetchRemoteBlob(B.sha256) : Promise.resolve(Buffer.alloc(0)),
			]);
			const localText = decodeUtf8Text(localBuf);
			const remoteText = decodeUtf8Text(remoteBuf);
			const baseText = B ? decodeUtf8Text(baseBuf) : "";
			if (localText !== null && remoteText !== null && baseText !== null) {
				const merged = mergeText3(baseText, localText, remoteText);
				const outBuf = Buffer.from(merged.text, "utf8");
				const mergedEntry = {
					path: p,
					data: outBuf.toString("base64"),
					sha256: hash(outBuf),
					executable: !!(L.executable || R.executable),
					bytes: outBuf.length,
				};
				if (merged.clean) {
					files.push(mergedEntry);
					autoMerged.push({ path: p, localEdits: merged.localEdits, remoteEdits: merged.remoteEdits });
				} else {
					conflicts.push({
						path: p, kind: "text", local: L, remote: R,
						conflicts: merged.conflicts, conflictedEntry: mergedEntry,
					});
					files.push(mergedEntry);
				}
				continue;
			}
		}

		conflicts.push({ path: p, kind: "binary", local: L, remote: R });
		files.push(L);
	}

	files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
	const meta = files.map(({ path, sha256, executable }) => ({ path, sha256, executable }));
	return {
		resource: { path: (remoteMeta ?? localMeta).path, kind: (remoteMeta ?? localMeta).kind ?? "skill", files, hash: jsonHash(meta) },
		keepLocal,
		takeRemote,
		deleteLocal,
		deleteRemote,
		autoMerged,
		conflicts,
	};
}

function stateDir(root, cfg) {
	// Exact path case preserves separate projects on case-sensitive filesystems. Tokens never become paths or metadata.
	return join(FERRY_HOME, "resource-sync", hash(`${cfg.server}\0${cfg.token}\0${realpathSync(root)}`));
}
function globalStateDir(cfg) {
	return join(FERRY_HOME, "resource-sync", hash(`${cfg.server}\0${cfg.token}\0global`));
}
function readState(dir) {
	try { return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")); }
	catch (e) { if (e.code === "ENOENT") return { bases: {} }; throw e; }
}
function atomicJson(file, value) {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${id()}.tmp`;
	writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
	renameSync(tmp, file);
}
function relocateResource(res, fromPrefix, toPrefix) {
	if (!res || fromPrefix === toPrefix) return res;
	const files = res.files.map((f) => ({
		...f,
		path: f.path === fromPrefix ? toPrefix : f.path.startsWith(`${fromPrefix}/`) ? `${toPrefix}${f.path.slice(fromPrefix.length)}` : f.path,
	}));
	return { ...res, path: toPrefix, files };
}

function acquireLock(dir) {
	const lock = join(dir, "lock");
	function stale(observed) {
		let pid;
		try { pid = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).pid; } catch { /* a new lock may still be writing its owner */ }
		if (Number.isInteger(pid) && pid > 0) {
			try { process.kill(pid, 0); }
			catch (e) { return e.code === "ESRCH"; }
			return false;
		}
		const info = statSync(lock);
		return Date.now() - (observed?.ino === info.ino ? observed.mtimeMs : info.mtimeMs) > 30000;
	}
	if (existsSync(lock) && stale()) {
		// Serialize stale-lock reclamation, then recheck in case another Client already replaced it.
		const reclaim = join(lock, "reclaim");
		const observed = statSync(lock);
		try { mkdirSync(reclaim); }
		catch {
			if (existsSync(reclaim) && Date.now() - statSync(reclaim).mtimeMs > 30000) rmSync(reclaim, { recursive: true });
			throw new Error("Another Client is recovering this project's sync lock. Retry the sync.");
		}
		if (stale(observed)) rmSync(lock, { recursive: true });
		else rmSync(reclaim, { recursive: true });
	}
	try { mkdirSync(lock); } catch { throw new Error("Another Client is syncing skills right now. Wait for it to finish."); }
	writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid }));
	return lock;
}

function skillContainerStop(root, relPath) {
	const parts = String(relPath ?? "").split("/").filter(Boolean);
	if (parts[0] === "skills" && parts.length >= 2) return resolve(root, "skills");
	if ((parts[0] === ".ferry" || parts[0] === ".claude") && parts[1] === "skills" && parts.length >= 3) {
		return resolve(root, parts[0], "skills");
	}
	return resolve(root);
}

function pruneEmptyDirs(dir, stopDir) {
	if (!existsSync(dir)) return;
	let s;
	try { s = lstatSync(dir); } catch { return; }
	if (!s.isDirectory() || s.isSymbolicLink()) return;
	let entries;
	try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
	for (const entry of entries) {
		if (entry.isDirectory() && !entry.isSymbolicLink()) {
			pruneEmptyDirs(join(dir, entry.name), stopDir);
		}
	}
	if (resolve(dir) === resolve(stopDir)) return;
	try {
		if (readdirSync(dir).length === 0) rmdirSync(dir);
	} catch { /* ignore non-empty or concurrent changes */ }
}

function writeFiles(root, files, remove) {
	for (const path of remove) {
		const file = checkedFile(root, path);
		if (existsSync(file) && !lstatSync(file).isDirectory()) rmSync(file);
	}
	function removeEmptyDirectory(dir) {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isDirectory()) throw new Error(`A local file blocks the pull: ${join(dir, entry.name)}`);
			removeEmptyDirectory(join(dir, entry.name));
		}
		rmdirSync(dir);
	}
	for (const f of files) {
		const file = checkedFile(root, f.path);
		if (existsSync(file) && lstatSync(file).isDirectory()) removeEmptyDirectory(file);
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.${id()}.tmp`;
		try {
			writeFileSync(tmp, Buffer.from(f.data, "base64"), { mode: f.executable ? 0o700 : 0o600 });
			renameSync(tmp, file);
			if (process.platform !== "win32") chmodSync(file, f.executable ? 0o700 : 0o600);
		} finally { rmSync(tmp, { force: true }); }
	}
	const rootAbs = resolve(root);
	for (const path of remove) {
		const stop = skillContainerStop(root, path);
		let cur = dirname(checkedFile(root, path));
		while (resolve(cur) !== stop && resolve(cur) !== rootAbs && resolve(cur) !== dirname(resolve(cur))) {
			try {
				if (!existsSync(cur) || lstatSync(cur).isSymbolicLink() || !lstatSync(cur).isDirectory()) break;
				if (readdirSync(cur).length > 0) break;
				rmdirSync(cur);
			} catch { break; }
			cur = dirname(cur);
		}
	}
}

export function recoverPull(root, dir) {
	const file = join(dir, "pending.json");
	if (!existsSync(file)) return;
	const journal = JSON.parse(readFileSync(file, "utf8"));
	// A completed state commit proves the files were installed before the process exited.
	if (readState(dir).transaction === journal.id) { rmSync(file); return; }
	for (const path of new Set([...journal.before.map((f) => f.path), ...journal.after.map((f) => f.path)])) {
		const current = checkedFile(root, path);
		const sha = existsSync(current) && lstatSync(current).isFile() ? hash(readFileSync(current)) : null;
		const allowed = [null, ...[...journal.before, ...journal.after].filter((f) => f.path === path).map((f) => f.sha256)];
		if (!allowed.includes(sha)) throw new Error(`An interrupted pull has a later local edit at ${path}. Restore from ${dir} before syncing.`);
	}
	writeFiles(root, journal.before, journal.after.filter((f) => !journal.before.some((b) => b.path === f.path)).map((f) => f.path));
	rmSync(file);
}

function pruneBackups(dir, keep = 20) {
	const bdir = join(dir, "backups");
	if (!existsSync(bdir)) return;
	try {
		const entries = readdirSync(bdir).filter((n) => n.endsWith(".json")).sort();
		for (const stale of entries.slice(0, Math.max(0, entries.length - keep))) {
			rmSync(join(bdir, stale), { force: true });
		}
	} catch { /* ignore cleanup errors */ }
}

export function applyPull(root, dir, before, after, state) {
	const oldFiles = before.flatMap((r) => r?.files ?? []);
	const newFiles = after.flatMap((r) => r?.files ?? []);
	const oldMap = new Map(oldFiles.map((f) => [f.path, f]));
	const newMap = new Map(newFiles.map((f) => [f.path, f]));
	// Validate all destinations before changing any file.
	for (const f of [...oldFiles, ...newFiles]) checkedFile(root, f.path);

	const toRemove = oldFiles.filter((f) => !newMap.has(f.path)).map((f) => f.path);
	const toWrite = newFiles.filter((f) => {
		const prev = oldMap.get(f.path);
		if (!prev || prev.sha256 !== f.sha256 || !!prev.executable !== !!f.executable) return true;
		if (typeof f.data === "string" && typeof prev.data === "string" && f.data !== prev.data) return true;
		if (typeof f.data === "string" && typeof prev.data !== "string" && hash(Buffer.from(f.data, "base64")) !== prev.sha256) return true;
		const disk = checkedFile(root, f.path);
		return !existsSync(disk) || !lstatSync(disk).isFile();
	});
	const writeSet = new Set(toWrite.map((f) => f.path));
	const removeSet = new Set(toRemove);

	const readOld = (f) => {
		if (typeof f.data === "string") return f;
		const disk = checkedFile(root, f.path);
		if (existsSync(disk) && lstatSync(disk).isFile()) {
			const buf = readFileSync(disk);
			return { ...f, data: buf.toString("base64"), sha256: hash(buf), bytes: buf.length };
		}
		return f;
	};
	const changedBefore = oldFiles.filter((f) => writeSet.has(f.path) || removeSet.has(f.path)).map(readOld);
	const journal = { id: id(), before: changedBefore, after: toWrite };
	const touchedPaths = [...new Set([...before, ...after].map((r) => r?.path).filter(Boolean))];
	const cleanupEmpty = () => {
		for (const rel of touchedPaths) {
			try {
				pruneEmptyDirs(checkedFile(root, rel), skillContainerStop(root, rel));
			} catch { /* ignore invalid or already removed paths */ }
		}
	};

	if (!toWrite.length && !toRemove.length) {
		cleanupEmpty();
		atomicJson(join(dir, "state.json"), { ...state, transaction: journal.id });
		return;
	}
	atomicJson(join(dir, "backups", `${Date.now()}-${journal.id}.json`), journal);
	pruneBackups(dir, 20);
	atomicJson(join(dir, "pending.json"), journal);
	try {
		writeFiles(root, toWrite, toRemove);
		cleanupEmpty();
		atomicJson(join(dir, "state.json"), { ...state, transaction: journal.id });
		rmSync(join(dir, "pending.json"));
	} catch (e) {
		recoverPull(root, dir);
		throw e;
	}
}

export function createResourceClient(cfg, { fetch: send = fetch, sleep, say } = {}) {
	const state = { chunk: chunkSize(cfg.chunkBytes) };
	const url = (path) => cfg.server.replace(/\/$/, "") + path;
	async function response(res) {
		const raw = await res.text();
		let b = {};
		if (raw) {
			try { b = JSON.parse(raw); }
			catch (e) {
				if (res.ok) throw new Error(`Resource sync stream interrupted (${raw.length} chars received): ${e.message}`);
			}
		}
		if (!res.ok) throw new Error(b.error?.message ?? b.detail ?? `Ferry resource sync HTTP ${res.status}`);
		return b;
	}
	async function api(path, body, signal) {
		if (!cfg.server || !cfg.token) throw new Error("Log in to Ferry first.");
		const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
		if (bytes?.length > state.chunk) throw new Error("Resource metadata exceeds the configured upload part size.");
		return response(await send(url(`/v1/ferry/resources/${path}`), {
			method: body === undefined ? "GET" : "POST", headers: serverHeaders(cfg, { "Content-Type": "application/json" }),
			body: bytes, signal: signal ?? AbortSignal.timeout(90000), redirect: "manual",
		}));
	}
	const uploader = createUploader(state, {
		sleep, say,
		gatewayConfirm: (res, text) => gatewayPage(res.headers.get("location"), text),
		post: (path, body, signal) => send(url(path), { method: "POST", headers: serverHeaders(cfg, { "Content-Type": "application/octet-stream" }),
			body, redirect: "manual", signal: signal ?? AbortSignal.timeout(90000) }),
	}, { upload: "/v1/ferry/resources/upload", commit: "/v1/ferry/resources/commit" });

	/** Ask the server which blob hashes it already stores (returns null on older servers without /have). */
	async function have(project, shas, signal) {
		const unique = [...new Set(shas.filter((s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)))];
		if (!unique.length) return new Set();
		const found = new Set();
		// Keep each /have request well below state.chunk (~68 bytes per sha256 in JSON).
		const batchSize = Math.max(64, Math.min(1000, Math.floor((state.chunk - 256) / 72)));
		for (let i = 0; i < unique.length; i += batchSize) {
			try {
				const res = await api(`projects/${project}/have`, { shas: unique.slice(i, i + batchSize) }, signal);
				if (!Array.isArray(res?.have)) return null;
				for (const s of res.have) found.add(s);
			} catch (e) {
				if (/HTTP 40[45]/.test(e.message)) return null;
				throw e;
			}
		}
		return found;
	}

	async function webLink(project, signal) {
		const res = await api(`projects/${project}/web-link`, {}, signal);
		const fullUrl = res.url && /^https?:\/\//i.test(res.url)
			? res.url
			: (res.path ? url(res.path) : res.url);
		return { ...res, url: fullUrl };
	}

	async function fetchBlobBytes(project, sha, signal) {
		const sliceLimit = Math.max(32768, Math.min(262144, Math.floor(state.chunk * 0.65)));
		try {
			const res = await api(`projects/${project}/blobs`, { shas: [sha] }, signal);
			if (typeof res?.blobs?.[sha] === "string") return Buffer.from(res.blobs[sha], "base64");
		} catch (e) {
			if (!/exceeds 512 KiB/i.test(e.message)) throw e;
		}
		const first = await api(`projects/${project}/blobs`, { sha, offset: 0, limit: sliceLimit }, signal);
		const total = Number(first?.total ?? 0);
		const parts = [Buffer.from(first.data ?? "", "base64")];
		for (let off = parts[0].length; off < total; off += sliceLimit) {
			const p = await api(`projects/${project}/blobs`, { sha, offset: off, limit: Math.min(sliceLimit, total - off) }, signal);
			parts.push(Buffer.from(p.data ?? "", "base64"));
		}
		return Buffer.concat(parts);
	}

	async function hydrateResource(project, remoteMeta, knownRes, revision, signal,
		{ onlyTextUnderBytes = null, onlyPaths = null, extraKnownBySha = null, onProgress = null, concurrency = 4 } = {}) {
		if (!remoteMeta) return null;
		const files = remoteMeta.files ?? [];
		if (files.every((f) => typeof f.data === "string")) return remoteMeta;
		if (files.some((f) => typeof f.bytes !== "number" || typeof f.sha256 !== "string")) {
			const q = new URLSearchParams({ path: remoteMeta.path, ...(revision !== undefined ? { revision: String(revision) } : {}) });
			return (await api(`projects/${project}?${q}`, undefined, signal)).resource ?? null;
		}
		const knownBySha = new Map();
		for (const kf of knownRes?.files ?? []) {
			if (typeof kf.sha256 === "string" && typeof kf.data === "string") knownBySha.set(kf.sha256, kf.data);
		}
		if (extraKnownBySha) {
			for (const [sha, val] of extraKnownBySha.entries()) {
				if (!knownBySha.has(sha)) knownBySha.set(sha, val);
			}
		}

		const need = new Map();
		let skippedFiles = 0;
		let skippedBytes = 0;
		for (const f of files) {
			if (onlyPaths && !onlyPaths.has(f.path)) continue;
			if (typeof f.data === "string") continue;
			if (knownBySha.has(f.sha256)) {
				skippedFiles++;
				skippedBytes += f.bytes ?? 0;
				continue;
			}
			if (onlyTextUnderBytes !== null && f.bytes > onlyTextUnderBytes) continue;
			need.set(f.sha256, f.bytes);
		}

		const fetched = new Map();
		if (need.size > 0) {
			const sliceLimit = Math.max(32768, Math.min(262144, Math.floor(state.chunk * 0.65)));
			const tasks = [];
			let smallBatch = [];
			let smallBytes = 0;
			const pushSmall = () => {
				if (!smallBatch.length) return;
				tasks.push({ kind: "batch", shas: smallBatch, bytes: smallBytes });
				smallBatch = [];
				smallBytes = 0;
			};
			const largeBuffers = new Map();
			for (const [sha, totalBytes] of need.entries()) {
				if (totalBytes === 0) { fetched.set(sha, ""); continue; }
				if (totalBytes <= sliceLimit) {
					if (smallBatch.length >= 64 || (smallBatch.length > 0 && smallBytes + totalBytes > sliceLimit)) pushSmall();
					smallBatch.push(sha);
					smallBytes += totalBytes;
				} else {
					pushSmall();
					const partCount = Math.ceil(totalBytes / sliceLimit);
					const arr = new Array(partCount);
					largeBuffers.set(sha, arr);
					for (let idx = 0, offset = 0; offset < totalBytes; idx++, offset += sliceLimit) {
						const limit = Math.min(sliceLimit, totalBytes - offset);
						tasks.push({ kind: "slice", sha, offset, limit, idx, bytes: limit });
					}
				}
			}
			pushSmall();

			const totalDownloadBytes = [...need.values()].reduce((a, b) => a + b, 0);
			let doneBytes = 0;
			let doneTasks = 0;
			let supported = true;
			let fatalError = null;
			let cursor = 0;
			onProgress?.({ doneBytes: 0, totalBytes: totalDownloadBytes, doneTasks: 0, totalTasks: tasks.length, skippedFiles, skippedBytes });

			const workers = Math.max(1, Math.min(concurrency, tasks.length));
			const runWorker = async () => {
				while (supported && !fatalError) {
					if (signal?.aborted) { fatalError = signal.reason ?? new Error("已取消同步"); return; }
					const i = cursor++;
					if (i >= tasks.length) return;
					const task = tasks[i];
					try {
						if (task.kind === "batch") {
							const res = await api(`projects/${project}/blobs`, { shas: task.shas }, signal);
							if (!res?.blobs || typeof res.blobs !== "object") { supported = false; return; }
							for (const [k, v] of Object.entries(res.blobs)) fetched.set(k, v);
						} else {
							const part = await api(`projects/${project}/blobs`, { sha: task.sha, offset: task.offset, limit: task.limit }, signal);
							if (typeof part?.data !== "string") { supported = false; return; }
							largeBuffers.get(task.sha)[task.idx] = Buffer.from(part.data, "base64");
						}
						doneBytes += task.bytes;
						doneTasks += 1;
						onProgress?.({ doneBytes, totalBytes: totalDownloadBytes, doneTasks, totalTasks: tasks.length, skippedFiles, skippedBytes });
					} catch (e) {
						if (/HTTP 40[45]/.test(e.message)) { supported = false; return; }
						fatalError = e;
						return;
					}
				}
			};
			await Promise.all(Array.from({ length: workers }, () => runWorker()));
			if (fatalError) throw fatalError;
			if (!supported) {
				const q = new URLSearchParams({ path: remoteMeta.path, ...(revision !== undefined ? { revision: String(revision) } : {}) });
				return (await api(`projects/${project}?${q}`, undefined, signal)).resource ?? null;
			}
			for (const [sha, arr] of largeBuffers.entries()) {
				fetched.set(sha, Buffer.concat(arr).toString("base64"));
			}
		}

		// Resolve lazy local blob loaders only for files that actually need data.
		const resolvedLocal = new Map();
		const outFiles = [];
		for (const f of files) {
			if (typeof f.data === "string") { outFiles.push(f); continue; }
			if (onlyPaths && !onlyPaths.has(f.path)) { outFiles.push(f); continue; }
			if (fetched.has(f.sha256)) { outFiles.push({ ...f, data: fetched.get(f.sha256) }); continue; }
			const localVal = knownBySha.get(f.sha256);
			if (typeof localVal === "string") { outFiles.push({ ...f, data: localVal }); continue; }
			if (typeof localVal === "function") {
				let b64 = resolvedLocal.get(f.sha256);
				if (b64 === undefined) {
					b64 = await localVal();
					resolvedLocal.set(f.sha256, b64);
				}
				outFiles.push({ ...f, data: b64 });
				continue;
			}
			outFiles.push({ ...f, data: "" });
		}
		return { ...remoteMeta, files: outFiles };
	}

	return {
		api,
		have,
		webLink,
		fetchBlobBytes,
		hydrateResource,
		async upload(project, revision, resources, signal, deletes = [], { knownServerShas = null, onProgress = null, concurrency = 4 } = {}) {
			const prepared = knownServerShas
				? resources.map((r) => ({
					...r,
					files: r.files.map((f) => {
						if (r.kind !== "hooks" && knownServerShas.has(f.sha256)) {
							const { data: _d, ...rest } = f;
							return rest;
						}
						return f;
					}),
				}))
				: resources;
			const bytes = Buffer.from(JSON.stringify({ put: prepared, delete: deletes }));
			if (bytes.length > MAX_BUNDLE) throw new Error("Resource bundle exceeds 96 MiB.");
			const q = new URLSearchParams({ project, base: String(revision), operation: id() });
			return response(await uploader.commit(bytes, q, signal, undefined, { concurrency, onProgress }));
		},
	};
}

async function confirmed(ctx, text, action) {
	if (!ctx.hasUI) throw new Error("Run /sync in the interactive Client to review and approve resource changes.");
	patchUISelect(ctx.ui);
	return await ctx.ui.select(text, [action, "取消"]) === action;
}

async function reviewChoices(ctx, text, actionLabels, getDiff) {
	if (!ctx.hasUI) throw new Error("Run /sync in the interactive Client to review and approve resource changes.");
	patchUISelect(ctx.ui);
	let cachedDiff = null;
	for (;;) {
		const choice = await ctx.ui.select(text, [...actionLabels, "查看文本差异", "取消"]);
		if (choice !== "查看文本差异") return choice;
		if (cachedDiff === null) {
			cachedDiff = typeof getDiff === "function" ? await getDiff() : String(getDiff ?? "");
		}
		await ctx.ui.editor("文本差异预览（此处编辑不会写入文件）", cachedDiff || "没有文本差异。二进制或删除文件见文件清单。");
	}
}

function openInBrowser(targetUrl) {
	try {
		if (process.platform === "darwin") {
			spawn("open", [targetUrl], { stdio: "ignore", detached: true }).unref();
		} else if (process.platform === "win32") {
			spawn("cmd", ["/c", "start", "", targetUrl], { stdio: "ignore", detached: true, windowsHide: true }).unref();
		} else {
			spawn("xdg-open", [targetUrl], { stdio: "ignore", detached: true }).unref();
		}
		return true;
	} catch { return false; }
}

function metaSnapshot(res, rev) {
	if (!res) return null;
	return {
		hash: res.hash,
		...(rev !== undefined ? { revision: rev } : {}),
		files: (res.files ?? []).map(({ path, sha256, executable, bytes }) => ({ path, sha256, executable: !!executable, bytes })),
	};
}

function validateDownloadedResource(targetRes, expectedPath) {
	const kind = resourceKind(targetRes.path);
	if (targetRes.path !== expectedPath || targetRes.kind !== kind || !Array.isArray(targetRes.files)
		|| !targetRes.files.length || targetRes.files.length > MAX_FILES) {
		throw new Error("Invalid downloaded resource.");
	}
	const names = new Set();
	for (const f of targetRes.files) {
		resourcePath(f.path);
		if (names.has(f.path.toLowerCase())) throw new Error("Duplicate downloaded file.");
		names.add(f.path.toLowerCase());
		if (kind === "skill" ? !f.path.startsWith(targetRes.path + "/") : f.path !== targetRes.path) throw new Error("Downloaded file is outside the resource.");
		if (typeof f.data === "string") {
			const bytes = Buffer.from(f.data, "base64");
			if (bytes.length > MAX_FILE || bytes.length !== f.bytes || hash(bytes) !== f.sha256) throw new Error("Downloaded checksum or size mismatch.");
		}
	}
	if (kind === "skill" && !targetRes.files.some((f) => f.path === targetRes.path + "/SKILL.md")) throw new Error("Downloaded skill needs SKILL.md.");
	if (jsonHash(targetRes.files.map(({ path, sha256, executable }) => ({ path, sha256, executable }))) !== targetRes.hash
		|| estimatedBundleBytes(targetRes.path, targetRes.files) > MAX_BUNDLE) {
		throw new Error("Downloaded resource hash or size mismatch.");
	}
}

export function createResources(cfg) {
	return (pi) => {
		const client = createResourceClient(cfg, { say: (text) => pi.sendMessage({ customType: "resource-sync", content: text, display: true }) });
		let working = false;
		async function run(args, ctx, signal) {
			if (working) throw new Error("Another resource sync is running in this Client.");
			working = true;
			try { return await sync(args, ctx, signal); }
			finally { working = false; }
		}

		async function ensureProjectBound(client, projects, projectArg, root, projectDir, projectState, ctx, signal, explicitBind = false) {
			const nonGlobal = projects.filter((p) => !isGlobalProject(p));
			let p = projectArg ? nonGlobal.find((x) => x.id === projectArg || x.name === projectArg) : null;
			if (projectArg && nonGlobal.filter((x) => x.name === projectArg).length > 1) throw new Error("Project name is ambiguous. Use its ID.");
			if (!p) {
				if (!ctx.hasUI) return { needsBinding: true, projects: nonGlobal, instruction: "Use /sync bind in the interactive Client." };
				const options = nonGlobal.map((x) => `${x.name} [${x.id}]`);
				const choice = await ctx.ui.select("关联当前本地项目到 Server 项目空间", [...options, "创建新项目"]);
				if (!choice) return { cancelled: true };
				p = nonGlobal[options.indexOf(choice)];
				if (!p) {
					const name = await ctx.ui.input("Server 项目名称", basename(root));
					if (!name || isGlobalProject({ name: name.trim() })) return { cancelled: true };
					p = await client.api("projects", { name }, signal);
				}
			}
			if (explicitBind || projectState.project?.id !== p.id) {
				if (!await confirmed(ctx, `将本地项目 ${root} 关联到 ${p.name} [${p.id}]？`, "关联")) return { cancelled: true };
				projectState.project = p;
				projectState.bases ??= {};
				projectState.baseSnapshots ??= {};
				atomicJson(join(projectDir, "state.json"), projectState);
			}
			return { project: p };
		}

		async function sync({ action = "status", selectors = [], scope, target, project, revision, all = false, askScope = false }, ctx, signal) {
			if (action === "push") action = "upload";
			if (action === "browser") action = "web";
			const isInstall = action === "install" || action === "pull";
			const cwd = resolve(ctx.cwd ?? process.cwd());
			const root = projectRoot(cwd);
			mkdirSync(FERRY_HOME, { recursive: true, mode: 0o700 });
			const projectDir = stateDir(root, cfg);
			const globalDir = globalStateDir(cfg);
			const lockDirs = [...new Set([globalDir, projectDir])].sort();
			for (const d of lockDirs) mkdirSync(d, { recursive: true, mode: 0o700 });
			const locks = [];
			try {
				for (const d of lockDirs) locks.push(acquireLock(d));
				recoverPull(FERRY_HOME, globalDir);
				recoverPull(root, projectDir);
				const globalState = readState(globalDir);
				globalState.bases ??= {};
				globalState.baseSnapshots ??= {};
				const projectState = readState(projectDir);
				projectState.bases ??= {};
				projectState.baseSnapshots ??= {};
				const localList = discoverResources(root, cwd);
				const builtins = builtinSkillNames();

				if (action === "list") {
					const projects = (await client.api("projects", undefined, signal)).projects;
					return {
						builtin: builtins,
						local: localList.map(({ label, path, scope: s, origin }) => ({ selector: label, path, scope: s, origin })),
						projects,
						globalLibrary: projects.find(isGlobalProject) ?? null,
						bound: projectState.project ?? null,
					};
				}

				const projects = (await client.api("projects", undefined, signal)).projects;
				if (action === "bind") {
					const bound = await ensureProjectBound(client, projects, project, root, projectDir, projectState, ctx, signal, true);
					return bound.cancelled || bound.needsBinding ? bound : { bound: bound.project };
				}

				const deletedMapByName = (headObj) => new Map((headObj?.deleted ?? []).map((d) => [basename(d.path), d]));
				const deletedMapByPath = (headObj) => new Map((headObj?.deleted ?? []).map((d) => [d.path, d]));

				if (action === "status") {
					const globalProj = projects.find(isGlobalProject) ?? null;
					const { globalHead, localGlobal, localProject, boundSummary } = await runWithProgress(ctx.ui, "正在检查本机与服务端 Skill 状态...", async ({ update, signal: opSig }) => {
						const gHead = globalProj ? await client.api(`projects/${globalProj.id}`, undefined, opSig) : { revision: 0, resources: [] };
						const sSkills = gHead.resources.filter((r) => r.kind === "skill");
						const sByName = new Map(sSkills.map((r) => [basename(r.path), r]));
						const gDeletedByName = deletedMapByName(gHead);
						const gList = [];
						const pList = [];
						for (let i = 0; i < localList.length; i++) {
							const item = localList[i];
							update({ current: i, total: localList.length, detail: `扫描 ${item.name} (${i + 1}/${localList.length})` });
							const { resource: res, emptyDirs } = await collectResourceMetaAsync(root, item.path, item.source, { signal: opSig });
							const remote = sByName.get(item.name);
							const trackedInGlobal = item.scope === "global" && Boolean(globalState.bases[`.ferry/skills/${item.name}`]);
							const deletedInfo = !remote ? (gDeletedByName.get(item.name) ?? (trackedInGlobal ? { path: `.ferry/skills/${item.name}`, last_hash: globalState.bases[`.ferry/skills/${item.name}`] } : null)) : null;
							const statusLabel = !remote
								? (deletedInfo ? "服务端已删除（运行 /sync install 可清理本机）" : "未上传到全局库")
								: remote.hash === res.hash
									? (emptyDirs.length ? "与全局库一致（含残留空目录，运行 /sync install 可清理）" : "与全局库一致")
									: "与全局库有差异";
							const entry = {
								name: item.name, selector: item.label, scope: item.scope, origin: item.origin,
								local: res.hash, server: remote?.hash ?? null,
								serverDeleted: Boolean(deletedInfo), emptyDirs,
								summary: summarizeSkillFiles(res.files, item.path), status: statusLabel,
							};
							if (item.scope === "global") gList.push(entry);
							else if (item.scope === "project") pList.push(entry);
						}
						let bSum = null;
						if (projectState.project && !scope) {
							const pHead = await client.api(`projects/${projectState.project.id}`, undefined, opSig).catch(() => null);
							if (pHead) {
								const bRes = [];
								for (const r of pHead.resources.filter((x) => x.kind === "skill")) {
									const full = checkedFile(root, r.path);
									const loc = existsSync(full) ? (await collectResourceMetaAsync(root, r.path, null, { signal: opSig })).resource : null;
									bRes.push({ path: r.path, ver: r.ver ?? 1, local: loc?.hash ?? null, server: r.hash, baseline: projectState.bases[r.path] ?? null, changes: changes(loc, r) });
								}
								bSum = { project: projectState.project, revision: pHead.revision, resources: bRes };
							}
						}
						return { globalHead: gHead, localGlobal: gList, localProject: pList, boundSummary: bSum };
					}, { signal });

					const serverSkills = globalHead.resources.filter((r) => r.kind === "skill");
					const localNames = new Set(localList.map((r) => r.name));
					const serverEntries = serverSkills.map((r) => {
						const name = basename(r.path);
						const ver = r.ver ?? 1;
						const g = localGlobal.find((x) => x.name === name);
						const p = localProject.find((x) => x.name === name);
						const stateNote = g ? (g.local === r.hash ? (g.emptyDirs?.length ? "本机全局有残留空目录可清理" : "本机全局已是最新") : "本机全局可更新")
							: p ? (p.local === r.hash ? (p.emptyDirs?.length ? "当前项目有残留空目录可清理" : "当前项目已是最新") : "当前项目有差异") : "本机未安装";
						return { name, ver, path: r.path, hash: r.hash, summary: summarizeSkillFiles(r.files, r.path), status: stateNote, installed: localNames.has(name) };
					});
					const deletedLocal = [...localGlobal, ...localProject].filter((x) => x.serverDeleted);

					const lines = [
						"Skill 同步概览",
						`内置 Skill（随客户端自带，无需同步）：${builtins.join(", ") || "无"}`,
						`本机全局 (${join(FERRY_HOME, "skills")})：${localGlobal.length ? `${localGlobal.length} 个` : "暂无"}`,
						...localGlobal.map((x) => `  - ${x.name}：${x.status} · ${x.summary}`),
						`当前项目 (${join(root, ".ferry", "skills")})：${localProject.length ? `${localProject.length} 个` : "暂无"}`,
						...localProject.map((x) => `  - ${x.name}：${x.status} · ${x.summary}`),
						...(deletedLocal.length ? [`服务端已删除但本机仍残留：${deletedLocal.map((x) => x.name).join(", ")}（运行 /sync install 可清理）`] : []),
						`服务端全局 Skill 库：${serverEntries.length ? `${serverEntries.length} 个（单个 Skill 独立版本）` : "暂无"}`,
						...serverEntries.map((x) => `  - ${x.name} (v${x.ver})：${x.status} · ${x.summary}`),
						...(boundSummary ? [`关联项目空间 ${boundSummary.project.name}：${boundSummary.resources.length} 个 Skill`] : []),
						"用法：/sync upload [名字] 增量上传；/sync install [名字] 增量拉取/合并；/sync web 浏览器一键 ZIP 下载",
					];
					return {
						builtin: builtins,
						project: globalProj ?? { id: null, name: GLOBAL_PROJECT_NAME },
						revision: globalHead.revision,
						localGlobal,
						localProject,
						deletedLocal: deletedLocal.map((x) => ({ name: x.name, scope: x.scope, selector: x.selector })),
						resources: serverEntries,
						boundProject: boundSummary,
						summaryText: lines.join("\n"),
					};
				}

				let chosenScope = scope;
				if (!chosenScope) {
					if (project) chosenScope = "project";
					else if (action === "upload" && askScope && ctx.hasUI) {
						const opts = [
							`上传到全局 Skill 库（默认，跨电脑通用）`,
							`上传到当前项目专属空间（${projectState.project ? projectState.project.name : `关联目录 ${basename(root)}`}）`,
							"取消",
						];
						const pick = await ctx.ui.select("选择上传目标空间（增量上传 SKILL.md 及 scripts/、references/ 等子文件）", opts);
						if (!pick || pick === "取消") return { cancelled: true };
						chosenScope = pick === opts[1] ? "project" : "global";
					} else if ((isInstall || action === "web") && askScope && ctx.hasUI && projectState.project) {
						const opts = [
							`从全局 Skill 库${action === "web" ? "打开下载页" : "安装"}（默认）`,
							`从当前关联项目空间 [${projectState.project.name}] ${action === "web" ? "打开下载页" : "安装"}`,
							"取消",
						];
						const pick = await ctx.ui.select("选择服务端 Skill 来源", opts);
						if (!pick || pick === "取消") return { cancelled: true };
						chosenScope = pick === opts[1] ? "project" : "global";
					} else {
						chosenScope = "global";
					}
				}

				let serverBucket;
				if (chosenScope === "global") {
					serverBucket = projects.find(isGlobalProject) ?? null;
					if (!serverBucket && action === "upload") {
						serverBucket = await client.api("projects", { name: GLOBAL_PROJECT_NAME }, signal);
					}
				} else {
					const bound = await ensureProjectBound(client, projects, project, root, projectDir, projectState, ctx, signal, false);
					if (bound.cancelled || bound.needsBinding) return bound;
					serverBucket = bound.project;
				}

				if (action === "history") {
					if (!serverBucket) return { history: [], message: "全局 Skill 库还没有历史提交记录。" };
					return client.api(`projects/${serverBucket.id}/history`, undefined, signal);
				}

				if (action === "web") {
					if (!serverBucket) {
						return {
							message: chosenScope === "global"
								? "服务端全局 Skill 库还没有任何 Skill。请先在已有 Skill 的电脑上运行 /sync upload 上传。"
								: `服务端项目 ${serverBucket?.name ?? ""} 中还没有任何 Skill。`,
						};
					}
					const link = await client.webLink(serverBucket.id, signal);
					return { webUrl: link.url, expiresIn: link.expires_in ?? 1800, bucket: serverBucket.name };
				}

				if (!["upload", "pull", "install", "delete"].includes(action)) {
					throw new Error("Use install, upload, pull, web, status, list, delete, history or bind.");
				}

				const head = serverBucket ? await client.api(`projects/${serverBucket.id}`, undefined, signal) : { revision: 0, resources: [] };
				const selected = isInstall && revision !== undefined && serverBucket
					? await client.api(`projects/${serverBucket.id}?revision=${revision}`, undefined, signal) : head;
				const remoteSkills = selected.resources.filter((r) => r.kind === "skill");
				const emptyServerResult = {
					message: chosenScope === "global"
						? "服务端全局 Skill 库还没有任何 Skill。请先在已有 Skill 的电脑上运行 /sync upload 上传。"
						: `服务端项目 ${serverBucket?.name ?? ""} 中还没有任何 Skill。`,
					resources: [],
				};
				const hasPotentialDeletedCleanup = Boolean(
					isInstall && serverBucket && revision === undefined
					&& ((head.deleted?.length ?? 0) > 0
						|| Object.values(globalState.bases).some(Boolean)
						|| Object.values(projectState.bases).some(Boolean))
				);

				if (action === "delete" && !remoteSkills.length) return emptyServerResult;
				if (isInstall && !remoteSkills.length && !hasPotentialDeletedCleanup) return emptyServerResult;

				let installTarget = target;
				if (isInstall && !installTarget) {
					if (ctx.hasUI) {
						const globalDest = join(FERRY_HOME, "skills");
						const projectDest = join(root, ".ferry", "skills");
						const opts = [
							`安装到本机全局 (${globalDest})（默认，所有项目通用）`,
							`仅安装到当前项目 (${projectDest})`,
							"取消",
						];
						const pick = await ctx.ui.select("选择 Skill 安装位置（包含 SKILL.md 及 scripts/、references/ 等全部子文件）", opts);
						if (!pick || pick === "取消") return { cancelled: true };
						installTarget = pick === opts[1] ? "project" : "global";
					} else {
						installTarget = chosenScope === "project" ? "project" : "global";
					}
				}

				const activeState = (isInstall ? installTarget : chosenScope) === "global" ? globalState : projectState;
				const activeDir = (isInstall ? installTarget : chosenScope) === "global" ? globalDir : projectDir;
				const headDeletedByPath = deletedMapByPath(head);
				const headDeletedByName = deletedMapByName(head);

				// Cross-directory local blob cache so unchanged large files in global/project skills are reused without re-downloading.
				const crossLocalBlobs = new Map();
				const registerLocalBlobs = (res, filePaths) => {
					if (!res || !filePaths) return;
					for (const f of res.files ?? []) {
						const disk = filePaths.get(f.path);
						if (disk && !crossLocalBlobs.has(f.sha256)) {
							crossLocalBlobs.set(f.sha256, async () => (await readFileAsync(disk)).toString("base64"));
						}
					}
				};

				let choices = [];
				if (action === "upload") {
					const collected = await runWithProgress(ctx.ui, "正在扫描本机 Skill...", async ({ update, signal: opSig }) => {
						const list = [];
						for (let i = 0; i < localList.length; i++) {
							const item = localList[i];
							update({ current: i, total: localList.length, detail: `扫描 ${item.name} (${i + 1}/${localList.length})` });
							const serverPath = chosenScope === "global" ? `.ferry/skills/${item.name}` : item.path;
							const { resource: res, skipped: sk, filePaths } = await collectResourceMetaAsync(root, serverPath, item.source ?? checkedFile(root, item.path), { signal: opSig });
							registerLocalBlobs(res, filePaths);
							const remote = head.resources.find((r) => r.path === serverPath) ?? null;
							const delInfo = !remote
								? (headDeletedByPath.get(serverPath)
									?? (chosenScope === "global" ? headDeletedByName.get(item.name) : null)
									?? (activeState.bases[serverPath] ? { path: serverPath, last_hash: activeState.bases[serverPath] } : null))
								: null;
							const serverDeleted = Boolean(delInfo);
							let localBehind = Boolean(remote && remote.hash !== res.hash && activeState.bases[serverPath] === res.hash);
							if (remote && remote.hash !== res.hash && !localBehind && serverBucket && /^[a-f0-9]{64}$/.test(res.hash)) {
								const q = new URLSearchParams({ path: serverPath, meta: "1", local_hash: res.hash });
								const r = await client.api(`projects/${serverBucket.id}?${q}`, undefined, opSig).catch(() => null);
								if (r?.local_is_ancestor === true) localBehind = true;
							}
							const badge = !remote
								? (serverDeleted ? "服务端已删除（本机残留）" : "未上传")
								: remote.hash === res.hash ? "已是最新"
									: localBehind ? "本机落后于服务端（请先 /sync install）" : "本地有更新";
							const destRoot = item.scope === "global" ? FERRY_HOME : root;
							const destPath = item.scope === "global" ? `skills/${item.name}` : item.path;
							list.push({ ...item, path: serverPath, destRoot, destPath, collected: res, filePaths, skipped: sk, remote, serverDeleted, localBehind, badge, summary: summarizeSkillFiles(res.files, serverPath) });
						}
						return list;
					}, { signal });

					if (all) {
						choices = collected.filter((c) => !c.serverDeleted && !c.localBehind && (!c.remote || c.remote.hash !== c.collected.hash));
						if (!choices.length) {
							const hasDel = collected.some((c) => c.serverDeleted);
							const hasBehind = collected.some((c) => c.localBehind);
							return {
								message: (hasDel || hasBehind)
									? `本机没有可上传的新改动（${[hasBehind ? "存在落后于服务端的 Skill" : "", hasDel ? "存在服务端已删除的本机残留 Skill" : ""].filter(Boolean).join("，")}，请先运行 /sync install 更新或清理）。`
									: "本机所有已读取的 Skill 均与服务端一致，无需上传。",
								resources: [],
							};
						}
					} else if (selectors.length) {
						for (const s of selectors) {
							const exact = collected.find((r) => r.label === s);
							if (exact) { choices.push(exact); continue; }
							const matched = collected.filter((r) => r.name === s);
							if (matched.length === 1) { choices.push(matched[0]); continue; }
							if (matched.length > 1 && ctx.hasUI) {
								const opts = matched.map((m) => `${m.name} [${m.origin}] · ${m.badge} · ${m.summary}`);
								const pick = await ctx.ui.select(`本机全局与当前项目都有同名 Skill "${s}"，选择要上传哪一份：`, [...opts, "取消"]);
								if (!pick || pick === "取消") return { cancelled: true };
								choices.push(matched[opts.indexOf(pick)]);
								continue;
							}
							const sel = selectResource(root, s, cwd);
							const serverPath = chosenScope === "global" ? `.ferry/skills/${sel.name ?? basename(sel.path)}` : sel.path;
							const { resource: res, skipped: sk, filePaths } = await collectResourceMetaAsync(root, serverPath, sel.source ?? checkedFile(root, sel.path), { signal });
							registerLocalBlobs(res, filePaths);
							const destRoot = sel.scope === "global" ? FERRY_HOME : root;
							const destPath = sel.scope === "global" ? `skills/${sel.name ?? basename(sel.path)}` : sel.path;
							choices.push({ ...sel, path: serverPath, destRoot, destPath, collected: res, filePaths, skipped: sk });
						}
					} else {
						if (!collected.length) {
							return {
								message: `当前未发现任何自定义 Skill（已加载内置 Skill：${builtins.join(", ") || "无"}）。请先放到 ${join(FERRY_HOME, "skills")} 或 .ferry/skills/ 下。`,
								resources: [],
							};
						}
						if (!ctx.hasUI) return { choose: collected.map((r) => r.label) };
						const changedIndices = collected.flatMap((c, i) => (!c.serverDeleted && !c.localBehind && (!c.remote || c.remote.hash !== c.collected.hash)) ? [i] : []);
						const allLabel = changedIndices.length >= 2 ? `全部上传有变化的 Skill（共 ${changedIndices.length} 个）` : null;
						const itemLabels = collected.map((c) => `${c.name} [${c.origin}] · ${c.badge} · ${c.summary}`);
						const header = `本机已读取 ${collected.length} 个自定义 Skill${builtins.length ? `（内置 ${builtins.join(", ")} 无需同步）` : ""} — 空格勾选指定多个，回车确认：`;
						const pickedIdx = await multiSelectDialog(ctx.ui, header, itemLabels, { allIndices: changedIndices, allLabel, signal });
						if (!pickedIdx?.length) return { cancelled: true };
						choices = pickedIdx.map((i) => collected[i]);
					}
				} else {
					const inspected = await runWithProgress(ctx.ui, "正在对比本机与服务端 Skill...", async ({ update, signal: opSig }) => {
						const list = [];
						for (let i = 0; i < remoteSkills.length; i++) {
							const r = remoteSkills[i];
							const name = basename(r.path);
							update({ current: i, total: remoteSkills.length, detail: `检查 ${name} (${i + 1}/${remoteSkills.length})` });
							const destPath = installTarget === "global" ? `skills/${name}` : (chosenScope === "global" ? `.ferry/skills/${name}` : r.path);
							const destRoot = installTarget === "global" ? FERRY_HOME : root;
							const existing = action === "delete" ? null : await collectExistingSkillMetaAsync(destRoot, destPath, r.path, { signal: opSig });
							if (existing) registerLocalBlobs(existing.resource, existing.filePaths);
							// Also index sibling local copy (e.g. global copy when installing to project) for zero-download blob reuse.
							if (isInstall) {
								const altRoot = installTarget === "global" ? root : FERRY_HOME;
								const altPath = installTarget === "global" ? `.ferry/skills/${name}` : `skills/${name}`;
								if (existsSync(join(altRoot, altPath, "SKILL.md"))) {
									const alt = await collectExistingSkillMetaAsync(altRoot, altPath, r.path, { signal: opSig }).catch(() => null);
									if (alt) registerLocalBlobs(alt.resource, alt.filePaths);
								}
							}
							const loc = existing?.resource ?? null;
							const emptyDirs = existing?.emptyDirs ?? [];
							const badge = action === "delete" ? "服务端现有"
								: !loc ? "未安装"
									: loc.hash !== r.hash ? "有更新可同步"
										: emptyDirs.length ? "有空目录待清理" : "已是最新";
							list.push({
								name, path: r.path, label: r.path, destPath, destRoot,
								localBefore: loc, filePaths: existing?.filePaths ?? new Map(), emptyDirs,
								remoteMeta: r, serverDeleted: false, badge, summary: summarizeSkillFiles(r.files, r.path),
							});
						}
						// Detect local skills that were deleted on the server (so /sync install can clean them up).
						if (isInstall && revision === undefined) {
							const destRoot = installTarget === "global" ? FERRY_HOME : root;
							const prefixes = installTarget === "global" ? ["skills"] : [".ferry/skills", ".claude/skills"];
							const remoteNames = new Set(remoteSkills.map((r) => basename(r.path)));
							const seenDeleted = new Set();
							for (const prefix of prefixes) {
								const containerDir = join(destRoot, prefix);
								if (!existsSync(containerDir)) continue;
								for (const name of readdirSync(containerDir).sort()) {
									if (excluded(name) || remoteNames.has(name)) continue;
									const full = join(containerDir, name);
									let st;
									try { st = lstatSync(full); } catch { continue; }
									if (!st.isDirectory() || st.isSymbolicLink()) continue;
									if (!existsSync(join(full, "SKILL.md"))) continue;
									const destPath = `${prefix}/${name}`;
									const canonicalPath = chosenScope === "global" ? `.ferry/skills/${name}` : destPath;
									if (seenDeleted.has(canonicalPath.toLowerCase())) continue;
									const baseKey = installTarget === "project" ? (chosenScope === "global" ? `.ferry/skills/${name}` : destPath) : canonicalPath;
									const delInfo = headDeletedByPath.get(canonicalPath)
										?? (chosenScope === "global" ? headDeletedByName.get(name) : null)
										?? null;
									const trackedBase = activeState.bases[baseKey] ?? null;
									if (!delInfo && !trackedBase) continue;
									const existing = await collectExistingSkillMetaAsync(destRoot, destPath, canonicalPath, { signal: opSig }).catch(() => null);
									if (!existing?.resource) continue;
									seenDeleted.add(canonicalPath.toLowerCase());
									registerLocalBlobs(existing.resource, existing.filePaths);
									list.push({
										name, path: canonicalPath, label: canonicalPath, destPath, destRoot,
										localBefore: existing.resource, filePaths: existing.filePaths, emptyDirs: existing.emptyDirs ?? [],
										remoteMeta: null, serverDeleted: true,
										deletedLastHash: delInfo?.last_hash ?? null,
										deletedLastRev: delInfo?.last_rev ?? null,
										badge: "服务端已删除（勾选可从本机清理）",
										summary: summarizeSkillFiles(existing.resource.files, canonicalPath),
									});
								}
							}
						}
						return list;
					}, { signal });

					if (!inspected.length) return emptyServerResult;
					const needsInstallAction = (c) => Boolean(
						c.serverDeleted || !c.localBefore || !c.remoteMeta
						|| c.localBefore.hash !== c.remoteMeta.hash
						|| (c.emptyDirs?.length ?? 0) > 0
					);

					if (all && isInstall) {
						choices = inspected.filter(needsInstallAction);
						if (!choices.length) choices = inspected;
					} else if (selectors.length) {
						choices = selectors.map((s) => {
							const matches = inspected.filter((r) => r.path === s || r.name === s);
							if (matches.length !== 1) throw new Error(`Choose an unambiguous Server resource path for ${s}.`);
							return matches[0];
						});
					} else {
						if (!ctx.hasUI) return { choose: inspected.map((r) => r.label) };
						const outdatedIndices = isInstall ? inspected.flatMap((c, i) => needsInstallAction(c) ? [i] : []) : [];
						const deletedCount = inspected.filter((c) => c.serverDeleted).length;
						const allLabel = outdatedIndices.length >= 2
							? `全部同步有变化的 Skill（共 ${outdatedIndices.length} 个${deletedCount ? `，含 ${deletedCount} 个服务端已删清理` : ""}）`
							: null;
						const itemLabels = inspected.map((c) => c.serverDeleted
							? `${c.name} [已删除] · ${c.badge} · ${c.summary}`
							: `${c.name} (v${c.remoteMeta.ver ?? 1}) · ${c.badge} · ${c.summary}`);
						const title = isInstall
							? `服务端 [${serverBucket.name}] ${remoteSkills.length} 个 Skill${deletedCount ? ` + 本机 ${deletedCount} 个服务端已删残留` : ""} — 空格勾选指定多个，回车同步到${installTarget === "global" ? "本机全局 (~/.ferry/skills)" : "当前项目 (.ferry/skills)"}：`
							: `选择要从服务端 [${serverBucket.name}] 删除的 Skill（可空格勾选多个，历史版本仍会保留）：`;
						const pickedIdx = await multiSelectDialog(ctx.ui, title, itemLabels, { allIndices: outdatedIndices, allLabel, signal });
						if (!pickedIdx?.length) return { cancelled: true };
						choices = pickedIdx.map((i) => inspected[i]);
					}
				}

				if (new Set(choices.map((r) => r.path.toLowerCase())).size !== choices.length) throw new Error("Choose each destination only once.");

				// Plan each skill using metadata + optional 3-way merge when both local and server diverged.
				const remoteBlobMemo = new Map();
				const fetchRemoteBlobCached = async (sha, opSig) => {
					if (remoteBlobMemo.has(sha)) return remoteBlobMemo.get(sha);
					const buf = await client.fetchBlobBytes(serverBucket.id, sha, opSig);
					remoteBlobMemo.set(sha, buf);
					return buf;
				};

				const { plans, knownServerShas } = await runWithProgress(ctx.ui, "正在分析差异与合并方案...", async ({ update, signal: opSig }) => {
					const outPlans = [];
					for (let i = 0; i < choices.length; i++) {
						const choice = choices[i];
						update({ current: i, total: choices.length, detail: `分析 ${choice.name ?? basename(choice.path)} (${i + 1}/${choices.length})` });
						const localMeta = action === "upload" ? choice.collected : (choice.localBefore ?? null);
						const localFilePaths = choice.filePaths ?? new Map();
						const serverMeta = choice.serverDeleted ? null : (isInstall ? choice.remoteMeta : (head.resources.find((r) => r.path === choice.path) ?? null));
						const baseKey = isInstall && installTarget === "project" ? (chosenScope === "global" ? `.ferry/skills/${basename(choice.path)}` : choice.path) : choice.path;
						const baseHash = activeState.bases[baseKey] ?? null;
						let baseSnap = activeState.baseSnapshots?.[baseKey] ?? null;
						const localBehindOnUpload = action === "upload" && Boolean(localMeta && serverMeta
							&& localMeta.hash !== serverMeta.hash
							&& (choice.localBehind || localMeta.hash === baseHash));
						let diverged = action !== "delete" && !choice.serverDeleted && Boolean(localMeta && serverMeta
							&& localMeta.hash !== serverMeta.hash
							&& (localBehindOnUpload || (localMeta.hash !== baseHash && serverMeta.hash !== baseHash)));

						let deletedLocalModified = false;
						if (choice.serverDeleted && localMeta) {
							const matchesKnown = (baseHash && localMeta.hash === baseHash)
								|| (choice.deletedLastHash && localMeta.hash === choice.deletedLastHash);
							if (!matchesKnown && serverBucket && /^[a-f0-9]{64}$/.test(localMeta.hash)) {
								const q = new URLSearchParams({ path: choice.path, meta: "1", local_hash: localMeta.hash });
								if (choice.deletedLastRev) q.set("revision", String(choice.deletedLastRev));
								const r = await client.api(`projects/${serverBucket.id}?${q}`, undefined, opSig).catch(() => null);
								deletedLocalModified = r?.local_is_ancestor !== true;
							} else {
								deletedLocalModified = !matchesKnown;
							}
						}

						let merge = null;
						if (diverged) {
							let localIsAncestor = localBehindOnUpload;
							const needBaseLookup = Boolean(baseHash && (!baseSnap || baseSnap.hash !== baseHash));
							if (serverBucket && !localBehindOnUpload) {
								const q = new URLSearchParams({ path: choice.path, meta: "1" });
								if (needBaseLookup) q.set("base_hash", baseHash);
								if (localMeta?.hash && /^[a-f0-9]{64}$/.test(localMeta.hash)) q.set("local_hash", localMeta.hash);
								if (isInstall && revision !== undefined) q.set("revision", String(revision));
								const r = await client.api(`projects/${serverBucket.id}?${q}`, undefined, opSig).catch(() => null);
								if (r?.base_resource) baseSnap = r.base_resource;
								if (r?.local_is_ancestor === true) localIsAncestor = true;
							}
							if (localIsAncestor && isInstall) {
								// Local matches an older server revision (e.g. unpacked via /sync web or missing state.json): fast-forward cleanly.
								diverged = false;
							} else if (localIsAncestor && action === "upload") {
								// Local is an older server revision: warn instead of silently overwriting newer server edits.
								merge = {
									resource: localMeta,
									keepLocal: [],
									takeRemote: [],
									deleteLocal: [],
									deleteRemote: [],
									autoMerged: [],
									conflicts: [{ path: choice.path, kind: "local-behind" }],
								};
							} else {
								const readLocal = async (f) => {
									if (typeof f.data === "string") return Buffer.from(f.data, "base64");
									const disk = localFilePaths.get(f.path);
									return disk ? readFileAsync(disk) : null;
								};
								const fetchBlob = async (sha) => {
									const inlineFile = serverMeta.files?.find((f) => f.sha256 === sha && typeof f.data === "string");
									if (inlineFile) return Buffer.from(inlineFile.data, "base64");
									return fetchRemoteBlobCached(sha, opSig).catch(() => null);
								};
								merge = await mergeSkill3(baseSnap, localMeta, serverMeta, { readLocal, fetchRemoteBlob: fetchBlob });
								// Preserve explicit conflict when a remote snapshot hash changed without per-file metadata diffs.
								if (!merge.conflicts.length && !merge.takeRemote.length && !merge.deleteRemote.length
									&& !merge.autoMerged.length && merge.resource.hash === localMeta.hash && localMeta.hash !== serverMeta.hash) {
									merge.conflicts.push({ path: choice.path, kind: "hash-mismatch" });
								}
							}
						}
						outPlans.push({
							choice, localMeta, localFilePaths, serverMeta, baseKey, baseHash, baseSnap,
							diverged, merge, deletedLocalModified, emptyDirs: choice.emptyDirs ?? [], skipped: choice.skipped ?? [],
						});
					}

					let serverShas = null;
					if (serverBucket && (action === "upload" || outPlans.some((p) => p.diverged && !p.merge?.conflicts.length))) {
						const allUploadShas = outPlans.flatMap((p) => {
							if (p.choice.serverDeleted) return [];
							const src = p.diverged && !p.merge?.conflicts.length ? p.merge.resource : p.localMeta;
							return (src?.files ?? []).map((f) => f.sha256);
						});
						serverShas = await client.have(serverBucket.id, allUploadShas, opSig);
					}
					return { plans: outPlans, knownServerShas: serverShas };
				}, { signal });

				// Build human-readable preview & accurate actual-transfer stats.
				const skipped = plans.flatMap((p) => p.skipped);
				const summaries = [];
				const preview = [];
				const mergeNotes = [];
				const conflictLines = [];
				let totalBundleBytes = 0;
				let transferBytes = 0;
				let reusedFiles = 0;
				let reusedBytes = 0;
				const countedTransferShas = new Set();

				for (const p of plans) {
					const skillName = basename(p.choice.path);
					if (p.choice.serverDeleted) {
						summaries.push(`${skillName}（服务端已删除，将从本机清理）：${summarizeSkillFiles(p.localMeta?.files ?? [], p.choice.path)}`);
						preview.push(...changes(p.localMeta, null));
						if (p.deletedLocalModified) {
							conflictLines.push(`! ${p.choice.path}（服务端已删除，但本机有未同步修改，清理前会自动备份）`);
						}
						continue;
					}
					const displayRes = action === "delete" ? p.serverMeta : (p.diverged && p.merge && !p.merge.conflicts.length ? p.merge.resource : (isInstall ? p.serverMeta : p.localMeta));
					if (displayRes) {
						summaries.push(`${skillName}：${summarizeSkillFiles(displayRes.files, p.choice.path)}`);
						totalBundleBytes += (displayRes.files ?? []).reduce((n, f) => n + (f.bytes ?? 0), 0);
					}
					if (p.diverged && p.merge) {
						const m = p.merge;
						if (m.conflicts.length) {
							for (const c of m.conflicts) {
								const why = c.kind === "text" ? `同位置文本冲突 ${c.conflicts} 处`
									: c.kind === "binary" ? "二进制文件两边都有修改"
										: c.kind === "modify-delete" ? "一边修改、另一边删除"
											: c.kind === "local-behind" ? "本机版本落后于服务端（请先运行 /sync install 更新）"
												: c.kind === "no-base" ? (c.local && !c.remote
													? "本机有此文件、服务端无（缺少共同基线，无法判断是本机新增还是服务端已删）"
													: "服务端有此文件、本机无（缺少共同基线，无法判断是服务端新增还是本机已删）")
													: "服务端与本机同时修改";
								conflictLines.push(`! ${c.path}（${why}）`);
							}
						}
						for (const fp of m.takeRemote) mergeNotes.push(`↓ 拉取服务端：${fp}`);
						for (const fp of m.deleteRemote) mergeNotes.push(`- 服务端已删：${fp}`);
						for (const fp of m.keepLocal) mergeNotes.push(`↑ 保留本机：${fp}`);
						for (const fp of m.deleteLocal) mergeNotes.push(`- 本机已删：${fp}`);
						for (const am of m.autoMerged) mergeNotes.push(`⇄ 同文件自动合并：${am.path}（保留本机 ${am.localEdits} 处 + 服务端 ${am.remoteEdits} 处不重叠改动）`);
						preview.push(...(action === "upload" ? changes(p.serverMeta, m.resource) : changes(p.localMeta, m.resource)));
					} else {
						preview.push(...(action === "upload" ? changes(p.serverMeta, p.localMeta)
							: action === "delete" ? changes(p.serverMeta, null) : changes(p.localMeta, p.serverMeta)));
					}
					if (isInstall && p.emptyDirs?.length) {
						for (const ed of p.emptyDirs) preview.push(`- ${ed}/（清理残留空目录）`);
					}

					// Calculate actual bytes needing network transfer (excluding files already present on target side).
					if (action === "upload" && p.localMeta) {
						const src = p.diverged && p.merge && !p.merge.conflicts.length ? p.merge.resource : p.localMeta;
						for (const f of src.files ?? []) {
							if (knownServerShas?.has(f.sha256)) { reusedFiles++; reusedBytes += f.bytes ?? 0; }
							else if (!countedTransferShas.has(f.sha256)) { countedTransferShas.add(f.sha256); transferBytes += f.bytes ?? 0; }
						}
					} else if (isInstall && p.serverMeta) {
						const src = p.diverged && p.merge && !p.merge.conflicts.length ? p.merge.resource : p.serverMeta;
						const localShas = new Set((p.localMeta?.files ?? []).map((f) => f.sha256));
						for (const f of src.files ?? []) {
							if (typeof f.data === "string" || localShas.has(f.sha256) || crossLocalBlobs.has(f.sha256)) {
								reusedFiles++; reusedBytes += f.bytes ?? 0;
							} else if (!countedTransferShas.has(f.sha256)) {
								countedTransferShas.add(f.sha256); transferBytes += f.bytes ?? 0;
							}
						}
					}
				}

				const hasServerDeleted = plans.some((p) => p.choice.serverDeleted);
				const hasDeletedConflict = plans.some((p) => p.deletedLocalModified);
				const hasCleanMerge = plans.some((p) => p.diverged && p.merge && !p.merge.conflicts.length);
				const hasTrueConflict = plans.some((p) => p.diverged && p.merge && p.merge.conflicts.length > 0);
				const allConflictsText = hasTrueConflict && !hasDeletedConflict && plans.every((p) => !p.diverged || p.merge.conflicts.every((c) => c.kind === "text"));

				const revNote = chosenScope === "global" && revision === undefined ? "" : ` (r${revision ?? head.revision})`;
				const destDesc = action === "upload"
					? `上传到服务端 [${serverBucket.name}]${revNote}`
					: action === "delete"
						? `从服务端 [${serverBucket.name}] 删除${revNote}`
						: `从服务端 [${serverBucket.name}]${revNote} 同步到${installTarget === "global" ? `本机全局 (${join(FERRY_HOME, "skills")})` : `当前项目 (${join(root, ".ferry", "skills")})`}`;
				const transferLine = action === "delete"
					? ""
					: action === "upload"
						? (knownServerShas
							? `实际需上传 ${fmtBytes(transferBytes)}（跳过服务端已有 ${reusedFiles} 个文件, ${fmtBytes(reusedBytes)}）；单分片上限 ${fmtBytes(chunkSize(cfg.chunkBytes))}\n`
							: `共 ${fmtBytes(totalBundleBytes)}；单个上传分片最多 ${fmtBytes(chunkSize(cfg.chunkBytes))}\n`)
						: `实际需下载 ${fmtBytes(transferBytes)}（跳过本机已有 ${reusedFiles} 个文件, ${fmtBytes(reusedBytes)}）\n`;

				const text = `${destDesc}\n` +
					(summaries.length ? `包含整包内容\n  ${summaries.join("\n  ")}\n` : "") +
					(mergeNotes.length ? `三方合并计划（自动保留两方不重叠改动）\n  ${mergeNotes.slice(0, 80).join("\n  ")}${mergeNotes.length > 80 ? `\n  ... 其余 ${mergeNotes.length - 80} 项` : ""}\n` : "") +
					`${preview.slice(0, 200).join("\n") || "文件内容相同"}${preview.length > 200 ? `\n... 其余 ${preview.length - 200} 个文件变更` : ""}\n` +
					transferLine +
					(skipped.length ? `已自动跳过本机私有配置/临时文件（${skipped.length} 个，如 local.md 不会上传）：${skipped.slice(0, 6).join(", ")}${skipped.length > 6 ? " ..." : ""}\n` : "") +
					(action === "delete"
						? `需确认覆盖或删除\n${plans.map((p) => p.choice.path).join("\n")}\n`
						: conflictLines.length
							? `需确认覆盖或删除（发现冲突或本机未同步修改）\n${conflictLines.join("\n")}\n`
							: hasServerDeleted
								? `将从本机清理服务端已删除的 Skill（自动保留 local.md 等私有文件并先备份）：\n${plans.filter((p) => p.choice.serverDeleted).map((p) => `  - ${p.choice.destPath}`).join("\n")}\n`
								: "");

				const OPT_SYNC = "确认同步";
				const OPT_OVERRIDE = "确认覆盖或删除";
				const OPT_MERGE_BOTH = "合并并双向同步（保留两边改动）";
				const OPT_MERGE_LOCAL = "仅合并到本机（保留两边改动）";
				const OPT_MARKERS = "写入冲突标记到本机（合并后再上传）";
				const actionLabels = action === "delete"
					? [OPT_OVERRIDE]
					: (hasTrueConflict || hasDeletedConflict)
						? [...(allConflictsText ? [OPT_MARKERS] : []), OPT_OVERRIDE]
						: hasCleanMerge
							? (action === "upload" ? [OPT_MERGE_BOTH, OPT_OVERRIDE] : [OPT_MERGE_LOCAL, OPT_MERGE_BOTH, OPT_OVERRIDE])
							: hasServerDeleted
								? [OPT_OVERRIDE]
								: [OPT_SYNC];

				// On-demand text diff loader (only fetches small changed text files if user clicks "查看文本差异").
				const loadPreviewDiff = async () => runWithProgress(ctx.ui, "正在加载文本差异...", async ({ signal: opSig }) => {
					const parts = [];
					for (const p of plans) {
						if (action === "delete") continue;
						const localFull = p.localMeta
							? await materializeResourceAsync(p.localMeta, p.localFilePaths, {
								onlyPaths: new Set((p.localMeta.files ?? []).filter((f) => (f.bytes ?? 0) <= 262144).map((f) => f.path)),
								signal: opSig,
							}) : null;
						const serverFull = p.serverMeta
							? await client.hydrateResource(serverBucket.id, p.serverMeta, localFull, revision ?? head.revision, opSig, { onlyTextUnderBytes: 262144 })
							: null;
						const diffText = action === "upload" ? textDiff(serverFull, localFull) : textDiff(localFull, serverFull);
						if (diffText) parts.push(diffText);
					}
					return parts.join("\n\n");
				}, { signal });

				const chosenAction = await reviewChoices(ctx, text, actionLabels, loadPreviewDiff);
				if (!chosenAction || chosenAction === "取消") return { cancelled: true };

				// Verify no local file changed while the confirmation dialog was open.
				for (const p of plans) {
					const c = p.choice;
					const now = action === "upload"
						? (await collectResourceMetaAsync(root, c.path, c.source ?? checkedFile(root, c.path), { signal })).resource
						: action === "delete" ? null : (await collectExistingSkillMetaAsync(c.destRoot, c.destPath, c.path, { signal }))?.resource ?? null;
					if ((now?.hash ?? null) !== (p.localMeta?.hash ?? null)) throw new Error("Local files changed after the preview. Review the sync again.");
				}

				const mode = chosenAction === OPT_MARKERS ? "markers"
					: chosenAction === OPT_MERGE_BOTH ? "merge-both"
						: chosenAction === OPT_MERGE_LOCAL ? "merge-local"
							: action === "delete" ? "delete"
								: isInstall ? "install" : "upload";

				// Helper: download only files missing/changed relative to local target disk.
				const downloadTarget = async (p, targetMeta, update, opSig) => {
					const localMap = new Map((p.localMeta?.files ?? []).map((f) => [f.path, f]));
					const changedPaths = new Set();
					for (const f of targetMeta.files ?? []) {
						const prev = localMap.get(f.path);
						if (!prev || prev.sha256 !== f.sha256 || !!prev.executable !== !!f.executable) changedPaths.add(f.path);
					}
					const full = await client.hydrateResource(serverBucket.id, targetMeta, p.localMeta, revision ?? head.revision, opSig, {
						onlyPaths: changedPaths,
						extraKnownBySha: crossLocalBlobs,
						onProgress: ({ doneBytes, totalBytes, doneTasks, totalTasks, skippedFiles }) => {
							update({
								current: doneBytes,
								total: totalBytes,
								detail: `${p.choice.name ?? basename(p.choice.path)} · ${fmtBytes(doneBytes)} / ${fmtBytes(totalBytes)} (${doneTasks}/${totalTasks} 片)`,
								note: skippedFiles ? `已跳过本机已有 ${skippedFiles} 个文件` : "",
							});
						},
					});
					if (!full) throw new Error(`Resource does not exist in revision ${revision ?? head.revision}: ${p.choice.path}`);
					validateDownloadedResource(full, p.choice.path);
					return full;
				};

				let result;
				if (mode === "delete") {
					result = await client.upload(serverBucket.id, head.revision, [], signal, plans.map((p) => p.choice.path));
					for (const p of plans) {
						activeState.bases[p.baseKey] = null;
						delete activeState.baseSnapshots[p.baseKey];
					}
					atomicJson(join(activeDir, "state.json"), activeState);
				} else if (mode === "install" || mode === "merge-local" || mode === "markers") {
					const downloaded = await runWithProgress(ctx.ui, "正在下载差异文件...", async ({ update, signal: opSig }) => {
						const out = [];
						for (const p of plans) {
							if (p.choice.serverDeleted) { out.push(null); continue; }
							const targetMeta = (mode === "merge-local" || mode === "markers") && p.diverged && p.merge
								? p.merge.resource : p.serverMeta;
							out.push(await downloadTarget(p, targetMeta, update, opSig));
						}
						return out;
					}, { signal });

					const installRoot = installTarget === "global" ? FERRY_HOME : root;
					const diskBefore = plans.map((p) => relocateResource(p.localMeta, p.choice.path, p.choice.destPath));
					const diskAfter = plans.map((p, i) => downloaded[i] ? relocateResource(downloaded[i], p.choice.path, p.choice.destPath) : null);
					for (const p of plans) {
						if (p.choice.serverDeleted) {
							delete activeState.bases[p.baseKey];
							delete activeState.baseSnapshots[p.baseKey];
							continue;
						}
						const serverHead = head.resources.find((s) => s.path === p.choice.path) ?? p.serverMeta;
						activeState.bases[p.baseKey] = serverHead?.hash ?? null;
						activeState.baseSnapshots[p.baseKey] = metaSnapshot(serverHead, head.revision);
					}
					applyPull(installRoot, activeDir, diskBefore, diskAfter, activeState);
					const installedPlans = plans.filter((p) => !p.choice.serverDeleted);
					const removedPlans = plans.filter((p) => p.choice.serverDeleted);
					const installedDirs = installedPlans.map((p) => join(installRoot, p.choice.destPath));
					const onboardingHints = installedPlans.flatMap((p, idx) => {
						const hint = extractSkillOnboarding(installedDirs[idx]);
						return hint ? [{ name: p.choice.name, hint }] : [];
					});
					const markerFiles = mode === "markers"
						? plans.flatMap((p) => (p.merge?.conflicts ?? []).map((c) => c.path))
						: [];
					result = {
						pulled: installedPlans.map((p) => installTarget === "global" ? `user:${p.choice.name}` : p.choice.destPath),
						removedLocal: removedPlans.map((p) => installTarget === "global" ? `user:${p.choice.name}` : p.choice.destPath),
						installedSkillNames: installedPlans.map((p) => p.choice.name),
						removedSkillNames: removedPlans.map((p) => p.choice.name),
						target: installTarget,
						installedPaths: installedDirs,
						onboardingHints,
						merged: mode === "merge-local",
						conflictMarkers: markerFiles,
						revision: revision ?? head.revision,
						backups: join(activeDir, "backups"),
						instruction: markerFiles.length
							? "Conflict markers (<<<<<<< / >>>>>>>) were written locally. Resolve them and run /sync upload."
							: "Use /reload when the current response has finished. Newly started subagents use the updated files.",
					};
				} else if (mode === "merge-both") {
					// Step 1: Hydrate merged resources (downloads only remote-changed files, reads only local-changed files not on server).
					const mergedFull = await runWithProgress(ctx.ui, "正在合并并双向同步...", async ({ update, signal: opSig }) => {
						const preparedLocalWrite = [];
						const preparedUpload = [];
						for (const p of plans) {
							if (p.choice.serverDeleted) {
								preparedLocalWrite.push(null);
								continue;
							}
							const targetMeta = p.diverged && p.merge ? p.merge.resource : (isInstall ? p.serverMeta : p.localMeta);
							// Download any remote files missing locally.
							const withRemote = await downloadTarget(p, targetMeta, update, opSig);
							preparedLocalWrite.push(withRemote);
							// For upload, materialize any local/merged file not already stored on server.
							const forUpload = await materializeResourceAsync(withRemote, p.localFilePaths, {
								omitShas: knownServerShas,
								signal: opSig,
							});
							preparedUpload.push(forUpload);
						}
						update({ title: "正在增量上传合并结果...", current: 0, total: 0, detail: "提交到服务端..." });
						const upRes = await client.upload(serverBucket.id, head.revision, preparedUpload, opSig, [], {
							knownServerShas,
							onProgress: ({ sentBytes, totalBytes, doneParts, totalParts }) => {
								update({
									current: sentBytes,
									total: totalBytes,
									detail: `上传 ${fmtBytes(sentBytes)} / ${fmtBytes(totalBytes)} (${doneParts}/${totalParts} 片)`,
								});
							},
						});
						return { upRes, preparedLocalWrite };
					}, { signal });

					// Step 2: Apply merged result to each skill's local directory so local & server match 100%.
					const byRoot = new Map();
					for (let i = 0; i < plans.length; i++) {
						const p = plans[i];
						const targetRoot = p.choice.destRoot ?? (chosenScope === "global" ? FERRY_HOME : root);
						const targetRel = p.choice.destPath ?? (chosenScope === "global" ? `skills/${basename(p.choice.path)}` : p.choice.path);
						const isGlobalDest = targetRoot === FERRY_HOME;
						const keyGroup = isGlobalDest ? "global" : "project";
						if (!byRoot.has(keyGroup)) byRoot.set(keyGroup, { root: targetRoot, dir: isGlobalDest ? globalDir : projectDir, state: isGlobalDest ? globalState : projectState, before: [], after: [] });
						const g = byRoot.get(keyGroup);
						g.before.push(relocateResource(p.localMeta, p.choice.path, targetRel));
						const bKey = isGlobalDest ? p.choice.path : targetRel;
						if (p.choice.serverDeleted || !mergedFull.preparedLocalWrite[i]) {
							g.after.push(null);
							delete g.state.bases[bKey];
							delete g.state.baseSnapshots[bKey];
							continue;
						}
						g.after.push(relocateResource(mergedFull.preparedLocalWrite[i], p.choice.path, targetRel));
						g.state.bases[bKey] = mergedFull.preparedLocalWrite[i].hash;
						g.state.baseSnapshots[bKey] = metaSnapshot(mergedFull.preparedLocalWrite[i], mergedFull.upRes.revision);
					}
					for (const g of byRoot.values()) {
						applyPull(g.root, g.dir, g.before, g.after, g.state);
					}
					const installedPlans = plans.filter((p) => !p.choice.serverDeleted);
					const removedPlans = plans.filter((p) => p.choice.serverDeleted);
					result = {
						...mergedFull.upRes,
						mergedBoth: true,
						pulled: installedPlans.map((p) => p.choice.destPath ?? p.choice.path),
						removedLocal: removedPlans.map((p) => p.choice.destPath ?? p.choice.path),
						installedSkillNames: installedPlans.map((p) => p.choice.name),
						removedSkillNames: removedPlans.map((p) => p.choice.name),
					};
				} else {
					// Incremental upload.
					const toUpload = await runWithProgress(ctx.ui, "正在增量上传 Skill...", async ({ update, signal: opSig }) => {
						const list = [];
						for (let i = 0; i < plans.length; i++) {
							const p = plans[i];
							update({ current: 0, total: 0, detail: `读取差异文件：${basename(p.choice.path)}` });
							list.push(await materializeResourceAsync(p.localMeta, p.localFilePaths, { omitShas: knownServerShas, signal: opSig }));
						}
						const upRes = await client.upload(serverBucket.id, head.revision, list, opSig, [], {
							knownServerShas,
							onProgress: ({ sentBytes, totalBytes, doneParts, totalParts }) => {
								update({
									current: sentBytes,
									total: totalBytes,
									detail: `上传 ${fmtBytes(sentBytes)} / ${fmtBytes(totalBytes)} (${doneParts}/${totalParts} 片)`,
									note: reusedFiles ? `已跳过服务端已有 ${reusedFiles} 个文件 (${fmtBytes(reusedBytes)})` : "",
								});
							},
						});
						return { upRes, list };
					}, { signal });
					result = toUpload.upRes;
					for (let i = 0; i < plans.length; i++) {
						const p = plans[i];
						activeState.bases[p.baseKey] = toUpload.list[i]?.hash ?? null;
						activeState.baseSnapshots[p.baseKey] = metaSnapshot(toUpload.list[i], result.revision);
					}
					atomicJson(join(activeDir, "state.json"), activeState);
				}

				return {
					...result,
					scope: chosenScope,
					bucket: serverBucket.name,
					resources: plans.map((p) => p.choice.path),
					skillNames: plans.map((p) => basename(p.choice.path)),
					changedFiles: preview,
				};
			} finally {
				for (const lock of locks.reverse()) rmSync(lock, { recursive: true, force: true });
			}
		}

		pi.registerTool({
			name: "project_resources", label: "Skill sync",
			description: "List, status, web-link, incremental upload or install/merge complete skill folders (SKILL.md plus scripts/, references/, examples/, templates/, etc.) via Ferry. " +
				"Use only when the user asks to sync or install skills. Default scope is 'global' (the user's cross-computer global skill library on the Server); " +
				"set scope='project' only for a folder-bound project workspace. For install/pull, target='global' writes to ~/.ferry/skills and target='project' writes to .ferry/skills. " +
				"Uploads skip files already stored on the Server and show the user a confirmation. Tool results contain file metadata, never script or reference file bodies.",
			parameters: Type.Object({
				action: Type.Union(["list", "bind", "status", "upload", "pull", "install", "web", "delete", "history"].map((s) => Type.Literal(s))),
				selectors: Type.Optional(Type.Array(Type.String())),
				scope: Type.Optional(Type.Union([Type.Literal("global"), Type.Literal("project")])),
				target: Type.Optional(Type.Union([Type.Literal("global"), Type.Literal("project")])),
				all: Type.Optional(Type.Boolean()),
				project: Type.Optional(Type.String()),
				revision: Type.Optional(Type.Integer({ minimum: 0 })),
			}),
			execute: async (_call, args, signal, _update, ctx) => {
				try {
					const result = await run(args, ctx, signal);
					return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
				} catch (e) { return { content: [{ type: "text", text: e.message }], isError: true }; }
			},
		});

		async function handleSyncCommand(args, ctx) {
			try {
				const parsed = parseSyncArgs(args);
				let action = parsed.action;
				if (!action) {
					const menu = [
						"install — 从服务端增量安装/合并 Skill（支持自动保留两方改动）",
						"upload  — 增量上传本机 Skill（跳过服务端已有文件，自动三方合并）",
						"web     — 打开浏览器可视化页面（直接浏览和一键 ZIP 下载服务端 Skill）",
						"status  — 查看本机已加载 Skill 与服务端同步状态",
						"history — 查看服务端历史版本记录",
						"delete  — 从服务端删除指定 Skill",
						"bind    — 关联当前目录到服务端独立项目空间",
					];
					const pick = await ctx.ui.select("Skill 同步与安装", menu);
					if (!pick) return;
					action = pick.split(/\s+/)[0];
				}
				const result = await run({
					action,
					selectors: action === "bind" ? [] : (parsed.selectors ?? (parsed.selector ? [parsed.selector] : [])),
					scope: parsed.scope,
					target: parsed.target,
					all: parsed.all,
					askScope: !parsed.scope,
					project: action === "bind" ? parsed.selector || undefined : undefined,
					revision: parsed.revision,
				}, ctx);

				if (result.cancelled) {
					ctx.ui.notify("已取消 Skill 同步。", "info");
					return;
				}
				if (result.webUrl) {
					const mins = Math.max(1, Math.round((result.expiresIn ?? 1800) / 60));
					ctx.ui.notify(
						`服务端 [${result.bucket}] 浏览器可视化下载页（约 ${mins} 分钟内有效）：\n${result.webUrl}\n\n` +
						`可直接查看文件清单并一键下载 ZIP（解压到 ~/.ferry/skills/ 即可）；上传修改仍通过 /sync upload。`,
						"info",
					);
					if (ctx.hasUI && typeof ctx.ui.custom === "function") {
						if (await confirmed(ctx, `是否在默认浏览器中打开下载页？\n${result.webUrl}`, "打开浏览器")) {
							openInBrowser(result.webUrl);
						}
					}
					return;
				}
				if (result.summaryText) {
					ctx.ui.notify(result.summaryText, "info");
					return;
				}
				if (result.message) {
					ctx.ui.notify(result.message, "info");
					return;
				}
				if (result.conflictMarkers?.length) {
					ctx.ui.notify(
						`已将冲突标记（<<<<<<< 本机 / >>>>>>> 服务端）写入本机：\n  ${result.conflictMarkers.join("\n  ")}\n` +
						`解决冲突后运行 /sync upload 上传合并结果（也可直接让 agent 帮你合并）。`,
						"info",
					);
					return;
				}
				if (result.mergedBoth) {
					const syncedNames = (result.installedSkillNames ?? result.skillNames).join(", ");
					const removedNote = result.removedSkillNames?.length ? `；并从本机清理了服务端已删除的 ${result.removedSkillNames.join(", ")}` : "";
					ctx.ui.notify(`已自动合并两方改动并双向同步 ${syncedNames}（本机和服务端已一致）${removedNote}。`, "info");
					if (await confirmed(ctx, "Skill 文件已更新。现在重载使其在当前会话立即生效？", "立即重载")) {
						await ctx.reload();
					}
					return;
				}
				if (result.pulled || result.removedLocal?.length) {
					const where = result.target === "global" ? `本机全局 (${join(FERRY_HOME, "skills")})` : `当前项目 (.ferry/skills)`;
					const hints = (result.onboardingHints ?? []).map((h) => `• [${h.name}] ${h.hint}`).join("\n");
					const parts = [];
					const installedNames = result.installedSkillNames ?? (result.pulled?.length ? result.skillNames : []);
					if (installedNames.length) {
						const verb = result.merged ? "已合并两方改动到本地" : "已安装/更新";
						parts.push(`${verb} ${installedNames.join(", ")} 到${where}。`);
					}
					if (result.removedSkillNames?.length) {
						parts.push(`已从${where}清理服务端已删除的 Skill：${result.removedSkillNames.join(", ")}（清理前已备份，私有配置如 local.md 已保留）。`);
					}
					const msg = (parts.join("\n") || `已完成同步到${where}。`) +
						(result.merged ? "\n本地已保留你的修改并合入服务端改动，需要同步回服务端时运行 /sync upload。" : "") +
						(hints ? `\n\n首次使用提示（可选，不配置也可直接使用）：\n${hints}` : "");
					ctx.ui.notify(msg, "info");
					if (await confirmed(ctx, "Skill 文件已更新。现在重载使其在当前会话立即生效？", "立即重载")) {
						await ctx.reload();
					}
					return;
				}
				if (action === "upload") {
					ctx.ui.notify(`已增量上传 ${result.skillNames.join(", ")} 到服务端 [${result.bucket}]。`, "info");
					return;
				}
				if (action === "delete") {
					ctx.ui.notify(`已从服务端 [${result.bucket}] 删除 ${result.skillNames.join(", ")}（历史可恢复）。`, "info");
					return;
				}
				ctx.ui.notify(JSON.stringify(result, null, 2), "info");
			} catch (e) { ctx.ui.notify(e.message, "error"); }
		}

		cfg.runSyncCommand = handleSyncCommand;

		pi.registerCommand("sync", {
			description: "Incremental skill sync with 3-way merge & browser ZIP download: /sync install | /sync upload | /sync web | /sync status",
			getArgumentCompletions: (prefix) => {
				const trimmed = String(prefix ?? "").trimStart();
				const actions = ["install", "upload", "pull", "web", "status", "history", "delete", "list", "bind"];
				if (!trimmed.includes(" ")) {
					return actions.filter((a) => a.startsWith(trimmed)).map((a) => ({ value: a, label: a }));
				}
				const [first, ...rest] = trimmed.split(/\s+/);
				const partial = trimmed.endsWith(" ") ? "" : rest.at(-1) ?? "";
				if (partial.startsWith("-")) {
					return ["--global", "--project", "--all"].filter((f) => f.startsWith(partial))
						.map((f) => ({ value: `${trimmed.slice(0, trimmed.length - partial.length)}${f}`, label: f }));
				}
				if (first === "upload" || first === "push") {
					try {
						const cwd = process.cwd();
						const found = discoverResources(projectRoot(cwd), cwd);
						return found.filter((r) => r.name.startsWith(partial)).map((r) => {
							const token = /\s/.test(r.name) ? `"${r.name}"` : r.name;
							return { value: `${first} ${token}`, label: `${r.name} [${r.origin}]` };
						});
					} catch { return []; }
				}
				return [];
			},
			handler: handleSyncCommand,
		});
	};
}

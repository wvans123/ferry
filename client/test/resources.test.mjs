import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const temp = mkdtempSync(join(tmpdir(), "ferry-resources-"));
process.env.FERRY_HOME = join(temp, "home");
const {
	GLOBAL_PROJECT_NAME, applyPull, builtinSkillNames, collectResource, createResourceClient, createResources,
	discoverResources, extractSkillOnboarding, mergeSkill3, mergeText3, parseSyncArgs, recoverPull, resourcePath,
	selectResource, summarizeSkillFiles, textDiff,
} = await import("../lib/resources.mjs");
after(() => rmSync(temp, { recursive: true, force: true }));
function project(name) { const root = join(temp, name); mkdirSync(root, { recursive: true }); return root; }
function file(root, path, text) { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); }
function skill(root, text = "hello", name = "research") {
	file(root, `.ferry/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: Research\n---\n${text}`);
	file(root, `.ferry/skills/${name}/references/note.md`, "reference");
	return collectResource(root, `.ferry/skills/${name}`).resource;
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

test("complete selected skill includes scripts, templates and references and excludes temp/credential files", () => {
	const root = project("collect");
	skill(root);
	file(root, ".ferry/skills/research/scripts/check.py", "print('check')");
	file(root, ".ferry/skills/research/scripts/check.pyc", "bytecode");
	file(root, ".ferry/skills/research/templates/deck.pptx", "pptx-bytes");
	file(root, ".ferry/skills/research/templates/~$deck.pptx", "office-lock");
	file(root, ".ferry/skills/research/.env", "SECRET");
	file(root, "AGENTS.md", "project rules are not part of skill sync");
	file(root, ".ferry/agents/reviewer.md", "agent definition");
	file(root, ".ferry/hooks.json", "{} ");
	const selected = selectResource(root, "research");
	const { resource, skipped } = collectResource(root, selected.path);
	assert.equal(resource.files.length, 4);
	assert.equal(skipped.length, 3);
	assert.ok(!JSON.stringify(resource).includes("SECRET"));
	assert.ok(!JSON.stringify(resource).includes("office-lock"));
	const summary = summarizeSkillFiles(resource.files, selected.path);
	assert.match(summary, /4 个文件.*SKILL\.md.*scripts\/×1.*templates\/×1/);
	assert.equal(selectResource(root, selected.path).path, selected.path);
	file(root, ".claude/skills/research/SKILL.md", "same name");
	assert.throws(() => selectResource(root, "research"), /Ambiguous/);
	file(process.env.FERRY_HOME, "skills/mine/SKILL.md", "user skill");
	assert.equal(selectResource(root, "user:mine").path, ".ferry/skills/mine");
	assert.ok(discoverResources(root).every((r) => r.path.includes("/skills/")));
	assert.throws(() => selectResource(root, "AGENTS.md"), /Only skills/);
	file(root, "custom/other/SKILL.md", "external skill");
	assert.equal(selectResource(root, join(root, "custom/other")).path, ".ferry/skills/other");
	assert.equal(selectResource(root, "custom/other").source, join(root, "custom/other"));
});

test("parseSyncArgs handles install/upload scopes, quoted names, multiple selectors and flags", () => {
	assert.deepEqual(parseSyncArgs('upload "my skill" -g'), {
		action: "upload", selector: "my skill", selectors: ["my skill"], scope: "global", target: undefined, all: false, revision: undefined,
	});
	assert.deepEqual(parseSyncArgs("install hw-ppt --project --revision 3"), {
		action: "install", selector: "hw-ppt", selectors: ["hw-ppt"], scope: undefined, target: "project", all: false, revision: 3,
	});
	assert.deepEqual(parseSyncArgs("install patent-idea 3gpp-tdoc-analysis,research-lite -g"), {
		action: "install", selector: "patent-idea 3gpp-tdoc-analysis,research-lite",
		selectors: ["patent-idea", "3gpp-tdoc-analysis", "research-lite"],
		scope: undefined, target: "global", all: false, revision: undefined,
	});
	assert.deepEqual(parseSyncArgs("install --global --all"), {
		action: "install", selector: "", selectors: [], scope: undefined, target: "global", all: true, revision: undefined,
	});
	assert.throws(() => parseSyncArgs("install -g -p"), /either --global or --project/);
});

test("unsafe paths, credential files, oversized files and symlinks are rejected", () => {
	for (const path of ["../AGENTS.md", "/AGENTS.md", "C:/AGENTS.md", "a\\b", "a/.env", "a/NUL.md", "a/x."]) assert.throws(() => resourcePath(path));
	const root = project("unsafe");
	skill(root);
	file(root, ".ferry/skills/research/large.bin", Buffer.alloc(16 * 1024 * 1024 + 1));
	assert.throws(() => collectResource(root, ".ferry/skills/research"), /16 MiB/);
	rmSync(join(root, ".ferry/skills/research/large.bin"));
	if (process.platform === "win32") return;
	symlinkSync(join(temp, "home"), join(root, ".ferry/skills/research/link"));
	assert.throws(() => collectResource(root, ".ferry/skills/research"), /Symlinks/);
});

test("resource transport reuses bounded uploader and adapts to company gateway rejection", async () => {
	const root = project("transport"), resource = skill(root, "中".repeat(130000));
	const sent = [], parts = new Map();
	let parsed;
	const client = createResourceClient({ server: "https://ferry.test", token: "secret", chunkBytes: 90000 }, {
		sleep: async () => {},
		fetch: async (url, opts) => {
			assert.equal(opts.headers.Authorization, "Bearer secret");
			sent.push(opts.body.length);
			assert.ok(opts.body.length <= 90000);
			if (opts.body.length > 48000) return new Response("blocked", { status: 403, headers: { "content-type": "text/html" } });
			const u = new URL(url);
			if (u.pathname.includes("/upload/")) {
				parts.set(Number(u.pathname.split("/").at(-1)), opts.body); return json({ ok: true });
			}
			assert.equal(u.pathname, "/v1/ferry/resources/commit");
			assert.equal(opts.body.length, 0);
			parsed = JSON.parse(Buffer.concat([...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p)).toString());
			return json({ ok: true, revision: 1 });
		},
	});
	assert.equal((await client.upload("project", 0, [resource])).revision, 1);
	assert.ok(sent.length > 5);
	assert.equal(parsed.put[0].files[0].data, resource.files[0].data);
});

test("pull saves backups, deletes removed files and can recover a process interrupted before state commit", () => {
	const root = project("pull"), dir = join(temp, "pull-state");
	const old = skill(root);
	file(root, ".ferry/skills/research/SKILL.md", "changed");
	rmSync(join(root, ".ferry/skills/research/references/note.md"));
	const next = collectResource(root, old.path).resource;
	applyPull(root, dir, [next], [old], { bases: { [old.path]: old.hash } });
	assert.match(readFileSync(join(root, old.path, "SKILL.md"), "utf8"), /hello/);
	assert.ok(existsSync(join(dir, "backups")));
	const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
	writeFileSync(join(dir, "pending.json"), JSON.stringify({ id: "interrupted", before: old.files, after: next.files }));
	writeFileSync(join(root, old.path, "SKILL.md"), Buffer.from(next.files[0].data, "base64"));
	recoverPull(root, dir);
	assert.match(readFileSync(join(root, old.path, "SKILL.md"), "utf8"), /hello/);
	applyPull(root, dir, [old], [next], state);
	assert.equal(existsSync(join(root, old.path, "references/note.md")), false);
});

test("interrupted pull refuses to overwrite a subsequent local edit", () => {
	const root = project("recover-edit"), dir = project("recover-edit-state"), old = skill(root);
	writeFileSync(join(dir, "pending.json"), JSON.stringify({ id: "interrupted", before: old.files, after: old.files }));
	file(root, old.path + "/SKILL.md", "later local edit");
	assert.throws(() => recoverPull(root, dir), /later local edit/);
	assert.equal(readFileSync(join(root, old.path, "SKILL.md"), "utf8"), "later local edit");
});

test("pull can change a tracked file into a directory and back without deleting untracked files", () => {
	const root = project("reshape"), dir = join(temp, "reshape-state");
	skill(root); file(root, ".ferry/skills/research/example", "old");
	const old = collectResource(root, ".ferry/skills/research").resource;
	rmSync(join(root, old.path, "example")); file(root, old.path + "/example/note.md", "nested");
	const next = collectResource(root, old.path).resource;
	applyPull(root, dir, [next], [old], { bases: {} });
	assert.equal(readFileSync(join(root, old.path, "example"), "utf8"), "old");
	applyPull(root, dir, [old], [next], { bases: {} });
	file(root, old.path + "/example/untracked.md", "keep");
	assert.throws(() => applyPull(root, dir, [next], [old], { bases: {} }), /blocks the pull/);
	assert.equal(readFileSync(join(root, old.path, "example/untracked.md"), "utf8"), "keep");
	assert.equal(readFileSync(join(root, old.path, "example/note.md"), "utf8"), "nested");
});

test("text diff previews actual changed lines without putting file contents in model results", () => {
	const root = project("diff"), a = skill(root, "before");
	const b = skill(root, "after");
	assert.match(textDiff(a, b), /- before\n\+ after/);
});

test("global skill sync works across directories without bind and supports installing to global or current project", async () => {
	const projA = project("proj-a"), projB = project("proj-b");
	// Remove any leftover global skills from earlier tests, then add hw-ppt with scripts and templates.
	rmSync(join(process.env.FERRY_HOME, "skills"), { recursive: true, force: true });
	file(process.env.FERRY_HOME, "skills/hw-ppt/SKILL.md", "---\nname: hw-ppt\ndescription: Slides\n---\nv1");
	file(process.env.FERRY_HOME, "skills/hw-ppt/scripts/build.py", "print('v1')\n");
	file(process.env.FERRY_HOME, "skills/hw-ppt/references/style.md", "red");

	let head = 0;
	let globalBucket = null;
	const store = new Map();
	const notices = [];
	let installChoice = 0; // 0 = global (~/.ferry/skills), 1 = current project (.ferry/skills)
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		const u = new URL(url);
		if (u.pathname.endsWith("/projects") && (!opts.method || opts.method === "GET")) {
			return json({ projects: globalBucket ? [globalBucket] : [] });
		}
		if (u.pathname.endsWith("/projects") && opts.method === "POST") {
			const body = JSON.parse(opts.body);
			globalBucket = { id: "g1", name: body.name };
			return json(globalBucket);
		}
		if (u.pathname.endsWith("/commit")) {
			const change = JSON.parse(opts.body);
			for (const r of change.put ?? []) store.set(r.path, r);
			for (const p of change.delete ?? []) store.delete(p);
			return json({ ok: true, revision: ++head });
		}
		const pathParam = u.searchParams.get("path");
		const list = [...store.values()].map((r) => ({
			...r, files: r.files.map(({ data: _d, ...meta }) => meta),
		}));
		return json({ id: "g1", name: GLOBAL_PROJECT_NAME, revision: head, resources: list, resource: pathParam ? store.get(pathParam) ?? null : undefined });
	};
	try {
		const commands = {}, tools = {};
		const cfg = { server: "http://mock-global", token: "tok" };
		createResources(cfg)({
			registerCommand: (n, def) => { commands[n] = def; },
			registerTool: (def) => { tools[def.name] = def; },
			sendMessage: () => {},
		});
		const makeCtx = (cwd) => ({
			cwd, hasUI: true,
			reload: async () => {},
			ui: {
				select: async (title, options) => {
					if (title.startsWith("选择上传目标空间")) return options[0]; // default global
					if (title.startsWith("选择 Skill 安装位置")) return options[installChoice];
					if (title.startsWith("Skill 文件已更新")) return "取消";
					return options[0]; // confirm sync / first item
				},
				editor: async () => {},
				notify: (msg) => notices.push(msg),
			},
		});

		// 1. Upload global hw-ppt from projA without any /sync bind; scripts/ and references/ are bundled.
		await commands.sync.handler("upload hw-ppt", makeCtx(projA));
		assert.equal(globalBucket?.name, GLOBAL_PROJECT_NAME);
		assert.equal(head, 1);
		const uploaded = store.get(".ferry/skills/hw-ppt");
		assert.equal(uploaded.files.length, 3);
		assert.ok(uploaded.files.some((f) => f.path.endsWith("/scripts/build.py")));

		// 2. Check /sync status from a completely different directory projB: sees built-in + global synced state.
		await commands.sync.handler("status", makeCtx(projB));
		assert.match(notices.at(-1), /hw-ppt：与全局库一致.*scripts\/×1/);

		// 3. Simulate a fresh computer (remove ~/.ferry/skills/hw-ppt) and install to global (~/.ferry/skills) via interactive prompt.
		rmSync(join(process.env.FERRY_HOME, "skills/hw-ppt"), { recursive: true, force: true });
		installChoice = 0;
		await commands.sync.handler("install hw-ppt", makeCtx(projB));
		assert.equal(readFileSync(join(process.env.FERRY_HOME, "skills/hw-ppt/scripts/build.py"), "utf8"), "print('v1')\n");
		assert.equal(existsSync(join(projB, ".ferry/skills/hw-ppt")), false);

		// 4. Also install into current project (.ferry/skills) by picking option 1 in the interactive location selector.
		installChoice = 1;
		await commands.sync.handler("install hw-ppt", makeCtx(projB));
		assert.equal(readFileSync(join(projB, ".ferry/skills/hw-ppt/scripts/build.py"), "utf8"), "print('v1')\n");

		// 5. Edit global hw-ppt while standing in projB and upload again: baseline from globalStateDir avoids false conflict!
		file(process.env.FERRY_HOME, "skills/hw-ppt/scripts/build.py", "print('v2')\n");
		await commands.sync.handler("upload user:hw-ppt -g", makeCtx(projB));
		assert.equal(head, 2);
	} finally { globalThis.fetch = originalFetch; }
});

test("project-scoped sync supports explicit names, approval cancellation, both-side conflict and stale-head failure", async () => {
	const root = project("extension"), selected = skill(root);
	let head = 0, server = null, answer = "确认同步", changeOnConfirm = false;
	const previews = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		const u = new URL(url);
		if (u.pathname.endsWith("/projects")) return json({ projects: [{ id: "p", name: "Project" }] });
		if (u.pathname.endsWith("/commit")) {
			if (Number(u.searchParams.get("base")) !== head) return json({ detail: "Server changed" }, 409);
			server = JSON.parse(opts.body).put[0]; return json({ ok: true, revision: ++head });
		}
		return json({ revision: head, resources: server ? [server] : [], resource: server });
	};
	try {
		const commands = {}, tools = {};
		createResources({ server: "http://mock", token: "a" })({ registerCommand: (n, def) => commands[n] = def, registerTool: (def) => tools[def.name] = def });
		const ctx = { cwd: root, hasUI: true, ui: {
			select: async (title, options) => {
				previews.push(title);
				if (title.startsWith("关联当前")) return options[0];
				if (title.startsWith("将本地")) return "关联";
				if (title.startsWith("选择 Skill 安装位置")) return options[1]; // current project
				if (changeOnConfirm) { head++; changeOnConfirm = false; }
				return answer;
			}, editor: async () => {}, notify: () => {},
		} };
		const exec = (args) => tools.project_resources.execute("id", { scope: "project", ...args }, undefined, undefined, ctx);
		const first = await exec({ action: "upload", selectors: ["research"] });
		assert.equal(first.details.revision, 1);
		assert.ok(!first.content[0].text.includes("description: Research"));
		// Two-sided edit must visibly require conflict approval.
		file(root, selected.path + "/SKILL.md", "local edit");
		server = { ...server, hash: "server edited" }; head++;
		answer = "取消";
		assert.equal((await exec({ action: "upload", selectors: ["research"] })).details.cancelled, true);
		assert.ok(previews.at(-1).includes("需确认覆盖"));
		answer = "确认覆盖或删除"; changeOnConfirm = true;
		const stale = await exec({ action: "upload", selectors: ["research"] });
		assert.equal(stale.isError, true); assert.match(stale.content[0].text, /Server changed/);
		// Direct slash command preserves a selector containing spaces.
		skill(root, "spaces", "my skill");
		answer = "确认同步";
		await commands.sync.handler('upload -p "my skill"', ctx);
		assert.equal(server.path, ".ferry/skills/my skill");
		file(root, server.path + "/SKILL.md", "unsynced local edit");
		answer = "确认覆盖或删除";
		const pulled = await exec({ action: "pull", target: "project", selectors: ["my skill"] });
		assert.deepEqual(pulled.details.pulled, [server.path]);
		assert.match(readFileSync(join(root, server.path, "SKILL.md"), "utf8"), /spaces/);
		server = { ...server, files: server.files.map((f, i) => i ? f : { ...f, data: "Y29ycnVwdA==" }) };
		const corrupt = await exec({ action: "pull", target: "project", selectors: ["my skill"] });
		assert.equal(corrupt.isError, true);
		assert.match(corrupt.content[0].text, /checksum/);
		assert.match(readFileSync(join(root, server.path, "SKILL.md"), "utf8"), /spaces/);
	} finally { globalThis.fetch = originalFetch; }
});

test("real Pi loader sees project and global skills in a new subagent and after reload", async () => {
	const root = project("loader"); skill(root);
	file(process.env.FERRY_HOME, "skills/global-one/SKILL.md", "---\nname: global-one\ndescription: Global skill\n---\nhi");
	const { skillDirs } = await import("../lib/commands.mjs");
	const { DefaultResourceLoader } = await import("@earendil-works/pi-coding-agent");
	const loader = new DefaultResourceLoader({ cwd: root, agentDir: join(temp, "pi"), noExtensions: true,
		noPromptTemplates: true, noThemes: true, additionalSkillPaths: skillDirs(root) });
	await loader.reload();
	assert.equal(loader.getSkills().skills.find((s) => s.name === "research")?.filePath, join(root, ".ferry/skills/research/SKILL.md"));
	assert.equal(loader.getSkills().skills.find((s) => s.name === "global-one")?.filePath, join(process.env.FERRY_HOME, "skills/global-one/SKILL.md"));
	skill(root, "updated");
	await loader.reload();
	assert.ok(loader.getSkills().skills.some((s) => s.name === "research"));
});

test("local.md and *.local.json workspace profiles are skipped on upload and preserved on install", () => {
	const root = project("local-profile");
	skill(root, "v1", "patent-idea");
	file(root, ".ferry/skills/patent-idea/references/guide.md", "shared guide");
	file(root, ".ferry/skills/patent-idea/references/local.md", "D:/Private/MyKB");
	file(root, ".ferry/skills/patent-idea/config.local.json", "{\"kb\":\"D:/Private\"}");

	const { resource: collected, skipped } = collectResource(root, ".ferry/skills/patent-idea");
	const paths = collected.files.map((f) => f.path);
	assert.ok(paths.includes(".ferry/skills/patent-idea/SKILL.md"));
	assert.ok(paths.includes(".ferry/skills/patent-idea/references/guide.md"));
	assert.ok(!paths.some((p) => p.includes("local.md") || p.includes(".local.json")));
	assert.equal(skipped.length, 2);

	// Simulate /sync install updating SKILL.md from v1 -> v2 while references/local.md exists on disk.
	const updatedRemote = {
		...collected,
		files: collected.files.map((f) => f.path.endsWith("SKILL.md")
			? { ...f, data: Buffer.from("---\nname: patent-idea\ndescription: v2\n---\nv2").toString("base64") }
			: f),
	};
	applyPull(root, join(temp, "local-profile-state"), [collected], [updatedRemote], { bases: {} });
	assert.match(readFileSync(join(root, ".ferry/skills/patent-idea/SKILL.md"), "utf8"), /v2/);
	assert.equal(readFileSync(join(root, ".ferry/skills/patent-idea/references/local.md"), "utf8"), "D:/Private/MyKB");
	assert.equal(readFileSync(join(root, ".ferry/skills/patent-idea/config.local.json"), "utf8"), "{\"kb\":\"D:/Private\"}");
});

test("first-install onboarding hint fires only before local.md exists and built-in skill-creator validates all built-in skills", async () => {
	assert.ok(builtinSkillNames().includes("skill-creator"));
	const freshHome = join(temp, "fresh-home");
	mkdirSync(freshHome, { recursive: true });
	const skillDir = join(freshHome, "skills", "patent-idea");
	file(freshHome, "skills/patent-idea/SKILL.md", [
		"---",
		"name: patent-idea",
		"description: Patent helper",
		"metadata:",
		'  onboarding: "我是用于写专利的 Skill。如有背景知识库可告知路径建立索引。"',
		"---",
		"# Patent Idea",
	].join("\n"));

	assert.match(extractSkillOnboarding(skillDir, freshHome) ?? "", /背景知识库/);
	file(freshHome, "local.md", "# Indexed KB\n");
	assert.equal(extractSkillOnboarding(skillDir, freshHome), null);

	const { validateSkillDir } = await import("../skills/skill-creator/scripts/validate_skill.mjs");
	const builtinsRoot = new URL("../skills/", import.meta.url);
	for (const name of builtinSkillNames()) {
		const issues = validateSkillDir(fileURLToPath(new URL(name, builtinsRoot)));
		assert.deepEqual(issues.filter((i) => i.level === "FAIL"), [], `built-in skill ${name} failed validation: ${JSON.stringify(issues)}`);
	}
});

test("mergeText3 preserves non-overlapping edits in different sections and marks overlapping conflicts", () => {
	const base = "# Title\n\n## Section 1\nalpha\nbeta\n\n## Section 2\ngamma\ndelta\n";
	const local = "# Title\n\n## Section 1\nalpha-local\nbeta\n\n## Section 2\ngamma\ndelta\n";
	const remote = "# Title\n\n## Section 1\nalpha\nbeta\n\n## Section 2\ngamma\ndelta-remote\n";
	const clean = mergeText3(base, local, remote);
	assert.equal(clean.clean, true);
	assert.equal(clean.conflicts, 0);
	assert.match(clean.text, /alpha-local/);
	assert.match(clean.text, /delta-remote/);

	// Overlapping edit to the same line produces Git conflict markers.
	const remoteClash = "# Title\n\n## Section 1\nalpha-remote\nbeta\n\n## Section 2\ngamma\ndelta\n";
	const clash = mergeText3(base, local, remoteClash);
	assert.equal(clash.clean, false);
	assert.equal(clash.conflicts, 1);
	assert.match(clash.text, /<<<<<<< 本机\nalpha-local\n=======\nalpha-remote\n>>>>>>> 服务端/);

	// Identical edit on both sides merges cleanly with zero conflicts.
	const same = mergeText3(base, local, local);
	assert.equal(same.clean, true);
	assert.equal(same.text, local);
});

test("mergeSkill3 auto-merges different files and non-overlapping text edits, and detects binary conflicts", async () => {
	const baseRoot = project("m3-base"), localRoot = project("m3-local"), remoteRoot = project("m3-remote");
	const baseMd = "---\nname: demo\ndescription: d\n---\n# Part 1\nA\n\n# Part 2\nB\n";
	const setup = (r, md, extra = {}) => {
		file(r, ".ferry/skills/demo/SKILL.md", md);
		file(r, ".ferry/skills/demo/assets/logo.bin", extra.bin ?? Buffer.from([0, 1, 2, 3]));
		for (const [k, v] of Object.entries(extra.files ?? {})) file(r, `.ferry/skills/demo/${k}`, v);
		return collectResource(r, ".ferry/skills/demo").resource;
	};
	const base = setup(baseRoot, baseMd);
	const local = setup(localRoot, baseMd.replace("A\n", "A-local\n"), { files: { "scripts/local.py": "print(1)\n" } });
	const remote = setup(remoteRoot, baseMd.replace("B\n", "B-remote\n"), { files: { "references/remote.md": "doc\n" } });
	const blobs = new Map([...base.files, ...remote.files].map((f) => [f.sha256, Buffer.from(f.data, "base64")]));

	const res = await mergeSkill3(base, local, remote, {
		readLocal: async (f) => Buffer.from(f.data, "base64"),
		fetchRemoteBlob: async (sha) => blobs.get(sha) ?? null,
	});
	assert.equal(res.conflicts.length, 0);
	assert.deepEqual(res.keepLocal, [".ferry/skills/demo/scripts/local.py"]);
	assert.deepEqual(res.takeRemote, [".ferry/skills/demo/references/remote.md"]);
	assert.equal(res.autoMerged.length, 1);
	const mergedMd = Buffer.from(res.resource.files.find((f) => f.path.endsWith("SKILL.md")).data, "base64").toString("utf8");
	assert.match(mergedMd, /A-local/);
	assert.match(mergedMd, /B-remote/);

	// Binary file changed on both sides reports a binary conflict.
	const localBin = setup(project("m3-bin-l"), baseMd, { bin: Buffer.from([0, 9, 9, 9]) });
	const remoteBin = setup(project("m3-bin-r"), baseMd, { bin: Buffer.from([0, 8, 8, 8]) });
	const binBlobs = new Map([...base.files, ...remoteBin.files].map((f) => [f.sha256, Buffer.from(f.data, "base64")]));
	const binRes = await mergeSkill3(base, localBin, remoteBin, {
		readLocal: async (f) => Buffer.from(f.data, "base64"),
		fetchRemoteBlob: async (sha) => binBlobs.get(sha) ?? null,
	});
	assert.equal(binRes.conflicts.length, 1);
	assert.equal(binRes.conflicts[0].kind, "binary");
});

test("incremental upload skips server-known blobs, clean 3-way merge syncs both ways, conflict markers work, and /sync web returns link", async () => {
	const proj = project("m3-e2e");
	rmSync(join(process.env.FERRY_HOME, "skills"), { recursive: true, force: true });
	const baseMd = "---\nname: deck\ndescription: Deck\n---\n## Rules\nR1\n\n## Layout\nL1\n";
	file(process.env.FERRY_HOME, "skills/deck/SKILL.md", baseMd);
	file(process.env.FERRY_HOME, "skills/deck/templates/big.bin", Buffer.alloc(64 * 1024, 0x55));

	let head = 0;
	const store = new Map();
	const blobStore = new Map();
	let lastCommitPayload = null;
	const notices = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		const u = new URL(url);
		if (u.pathname.endsWith("/projects") && (!opts.method || opts.method === "GET")) {
			return json({ projects: [{ id: "g1", name: GLOBAL_PROJECT_NAME }] });
		}
		if (u.pathname.endsWith("/have")) {
			const { shas } = JSON.parse(opts.body);
			return json({ have: shas.filter((s) => blobStore.has(s)) });
		}
		if (u.pathname.endsWith("/blobs")) {
			const body = JSON.parse(opts.body);
			if (body.shas) {
				const out = {};
				for (const s of body.shas) out[s] = blobStore.get(s);
				return json({ blobs: out });
			}
			const raw = Buffer.from(blobStore.get(body.sha), "base64");
			return json({ sha: body.sha, total: raw.length, offset: body.offset, data: raw.subarray(body.offset, body.offset + body.limit).toString("base64") });
		}
		if (u.pathname.endsWith("/web-link")) {
			return json({ path: "/m/skills/tok123", url: "https://ferry.test/m/skills/tok123", expires_in: 1800 });
		}
		if (u.pathname.endsWith("/commit")) {
			const change = JSON.parse(opts.body);
			lastCommitPayload = change;
			for (const r of change.put ?? []) {
				const resolvedFiles = r.files.map((f) => {
					if (typeof f.data === "string") blobStore.set(f.sha256, f.data);
					return { ...f, data: f.data ?? blobStore.get(f.sha256) };
				});
				store.set(r.path, { ...r, files: resolvedFiles });
			}
			return json({ ok: true, revision: ++head });
		}
		const list = [...store.values()].map((r) => ({ ...r, files: r.files.map(({ data: _d, ...meta }) => meta) }));
		return json({ id: "g1", name: GLOBAL_PROJECT_NAME, revision: head, resources: list });
	};
	try {
		const commands = {};
		createResources({ server: "https://ferry.test", token: "tok" })({
			registerCommand: (n, def) => { commands[n] = def; },
			registerTool: () => {},
			sendMessage: () => {},
		});
		let pickOverride = null;
		const makeCtx = () => ({
			cwd: proj, hasUI: true, reload: async () => {},
			ui: {
				select: async (title, options) => {
					if (title.startsWith("Skill 文件已更新")) return "取消";
					if (pickOverride) { const p = pickOverride; pickOverride = null; return options.find((o) => o.includes(p)) ?? options[0]; }
					return options[0];
				},
				editor: async () => {},
				notify: (m) => notices.push(m),
			},
		});

		// 1. Initial upload establishes baseline (and stores big.bin in blobStore).
		await commands.sync.handler("upload deck -g", makeCtx());
		assert.equal(head, 1);
		assert.equal(typeof lastCommitPayload.put[0].files.find((f) => f.path.endsWith("big.bin")).data, "string");

		// 2. Diverge: remote edits Layout + adds remote.md; local edits Rules + adds local.py.
		const srv = store.get(".ferry/skills/deck");
		const remoteMdBuf = Buffer.from(baseMd.replace("L1\n", "L2-from-mac\n"), "utf8");
		const remoteExtraBuf = Buffer.from("from mac\n", "utf8");
		const remProject = project("m3-e2e-rem");
		file(remProject, ".ferry/skills/deck/SKILL.md", remoteMdBuf);
		file(remProject, ".ferry/skills/deck/templates/big.bin", Buffer.alloc(64 * 1024, 0x55));
		file(remProject, ".ferry/skills/deck/references/from-mac.md", remoteExtraBuf);
		const remRes = collectResource(remProject, ".ferry/skills/deck").resource;
		for (const f of remRes.files) blobStore.set(f.sha256, f.data);
		store.set(".ferry/skills/deck", remRes);
		head++;

		file(process.env.FERRY_HOME, "skills/deck/SKILL.md", baseMd.replace("R1\n", "R2-from-pc\n"));
		file(process.env.FERRY_HOME, "skills/deck/scripts/from-pc.py", "print('pc')\n");

		// 3. /sync upload auto-merges both sides & omits unchanged 64 KB big.bin data!
		pickOverride = "合并并双向同步";
		await commands.sync.handler("upload deck -g", makeCtx());
		assert.equal(head, 3);
		const bigInCommit = lastCommitPayload.put[0].files.find((f) => f.path.endsWith("big.bin"));
		assert.equal(bigInCommit.data, undefined, "unchanged big.bin must not be re-uploaded");
		const finalLocalMd = readFileSync(join(process.env.FERRY_HOME, "skills/deck/SKILL.md"), "utf8");
		assert.match(finalLocalMd, /R2-from-pc/);
		assert.match(finalLocalMd, /L2-from-mac/);
		assert.equal(readFileSync(join(process.env.FERRY_HOME, "skills/deck/references/from-mac.md"), "utf8"), "from mac\n");
		assert.equal(readFileSync(join(process.env.FERRY_HOME, "skills/deck/scripts/from-pc.py"), "utf8"), "print('pc')\n");

		// Verify incremental backup did NOT embed unchanged 64 KB big.bin!
		const syncBase = join(process.env.FERRY_HOME, "resource-sync");
		const bdir = readdirSync(syncBase).map((d) => join(syncBase, d, "backups")).find((d) => existsSync(d));
		assert.ok(bdir, "expected a backup directory");
		const latestBackup = readdirSync(bdir).sort().at(-1);
		const backupJson = JSON.parse(readFileSync(join(bdir, latestBackup), "utf8"));
		assert.ok(!backupJson.after.some((f) => f.path.endsWith("big.bin")), "unchanged big.bin must not be rewritten/backed up");

		// 4. Overlapping same-line conflict -> write conflict markers locally without pushing broken markers to server!
		const remClashProj = project("m3-e2e-clash");
		file(remClashProj, ".ferry/skills/deck/SKILL.md", finalLocalMd.replace("R2-from-pc", "R3-server"));
		file(remClashProj, ".ferry/skills/deck/templates/big.bin", Buffer.alloc(64 * 1024, 0x55));
		file(remClashProj, ".ferry/skills/deck/references/from-mac.md", remoteExtraBuf);
		file(remClashProj, ".ferry/skills/deck/scripts/from-pc.py", "print('pc')\n");
		const remClash = collectResource(remClashProj, ".ferry/skills/deck").resource;
		for (const f of remClash.files) blobStore.set(f.sha256, f.data);
		store.set(".ferry/skills/deck", remClash);
		head++;

		file(process.env.FERRY_HOME, "skills/deck/SKILL.md", finalLocalMd.replace("R2-from-pc", "R3-local"));
		pickOverride = "写入冲突标记";
		await commands.sync.handler("install deck -g", makeCtx());
		assert.equal(head, 4); // server untouched!
		const marked = readFileSync(join(process.env.FERRY_HOME, "skills/deck/SKILL.md"), "utf8");
		assert.match(marked, /<<<<<<< 本机[\s\S]*R3-local[\s\S]*=======[\s\S]*R3-server[\s\S]*>>>>>>> 服务端/);

		// 5. /sync web returns signed browser ZIP download URL.
		await commands.sync.handler("web", makeCtx());
		assert.match(notices.at(-1), /https:\/\/ferry\.test\/m\/skills\/tok123/);
	} finally { globalThis.fetch = originalFetch; }
});

test("applyPull removes emptied nested subdirectories while preserving local.md and non-empty dirs", () => {
	const root = project("prune-empty"), dir = join(temp, "prune-empty-state");
	skill(root, "v1", "hw-ppt");
	file(root, ".ferry/skills/hw-ppt/references/patent-samples/a.png", Buffer.from([1, 2, 3]));
	file(root, ".ferry/skills/hw-ppt/references/samples/sub/b.png", Buffer.from([4, 5, 6]));
	file(root, ".ferry/skills/hw-ppt/references/keep-me/tracked.md", "will be removed");
	file(root, ".ferry/skills/hw-ppt/references/keep-me/local.md", "private kb path");
	const before = collectResource(root, ".ferry/skills/hw-ppt").resource;

	const afterRoot = project("prune-empty-after");
	skill(afterRoot, "v2", "hw-ppt");
	const after = collectResource(afterRoot, ".ferry/skills/hw-ppt").resource;

	applyPull(root, dir, [before], [after], { bases: { [after.path]: after.hash } });
	assert.equal(existsSync(join(root, ".ferry/skills/hw-ppt/references/patent-samples")), false);
	assert.equal(existsSync(join(root, ".ferry/skills/hw-ppt/references/samples")), false);
	assert.equal(existsSync(join(root, ".ferry/skills/hw-ppt/references/keep-me/tracked.md")), false);
	assert.equal(readFileSync(join(root, ".ferry/skills/hw-ppt/references/keep-me/local.md"), "utf8"), "private kb path");

	// Even when file hashes already match, applyPull prunes leftover empty subdirectories.
	mkdirSync(join(root, ".ferry/skills/hw-ppt/references/leftover/nested"), { recursive: true });
	applyPull(root, dir, [after], [after], { bases: { [after.path]: after.hash } });
	assert.equal(existsSync(join(root, ".ferry/skills/hw-ppt/references/leftover")), false);
	assert.equal(readFileSync(join(root, ".ferry/skills/hw-ppt/references/keep-me/local.md"), "utf8"), "private kb path");
});

test("mergeSkill3 without common base flags one-sided files as no-base conflict instead of keeping server-deleted files", async () => {
	const localRoot = project("m3-nobase-l"), remoteRoot = project("m3-nobase-r");
	const md = "---\nname: demo\ndescription: d\n---\nhello\n";
	file(localRoot, ".ferry/skills/demo/SKILL.md", md);
	file(localRoot, ".ferry/skills/demo/references/deleted-on-server.md", "stale");
	file(remoteRoot, ".ferry/skills/demo/SKILL.md", md);
	const local = collectResource(localRoot, ".ferry/skills/demo").resource;
	const remote = collectResource(remoteRoot, ".ferry/skills/demo").resource;

	const res = await mergeSkill3(null, local, remote);
	assert.equal(res.keepLocal.length, 0);
	assert.equal(res.conflicts.length, 1);
	assert.equal(res.conflicts[0].kind, "no-base");
	assert.equal(res.conflicts[0].path, ".ferry/skills/demo/references/deleted-on-server.md");
});

test("server-deleted skills, ancestor fast-forward without state.json, and leftover empty dirs sync cleanly", async () => {
	const proj = project("del-sync");
	rmSync(join(process.env.FERRY_HOME, "skills"), { recursive: true, force: true });
	rmSync(join(process.env.FERRY_HOME, "resource-sync"), { recursive: true, force: true });

	file(process.env.FERRY_HOME, "skills/hw-ppt/SKILL.md", "---\nname: hw-ppt\ndescription: Slides\n---\nv1\n");
	file(process.env.FERRY_HOME, "skills/hw-ppt/references/patent-samples/s1.txt", "sample1");
	file(process.env.FERRY_HOME, "skills/grill-me/SKILL.md", "---\nname: grill-me\ndescription: Grill\n---\nv1\n");
	file(process.env.FERRY_HOME, "skills/grill-me/references/local.md", "keep my private notes");
	file(process.env.FERRY_HOME, "skills/old-clean/SKILL.md", "---\nname: old-clean\ndescription: Old\n---\nv1\n");
	file(process.env.FERRY_HOME, "skills/my-draft/SKILL.md", "---\nname: my-draft\ndescription: Draft\n---\nlocal only\n");

	let head = 0;
	const history = [];
	const store = new Map();
	const blobStore = new Map();
	const notices = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		const u = new URL(url);
		if (u.pathname.endsWith("/projects") && (!opts.method || opts.method === "GET")) {
			return json({ projects: [{ id: "g1", name: GLOBAL_PROJECT_NAME }] });
		}
		if (u.pathname.endsWith("/have")) {
			const { shas } = JSON.parse(opts.body);
			return json({ have: shas.filter((s) => blobStore.has(s)) });
		}
		if (u.pathname.endsWith("/blobs")) {
			const body = JSON.parse(opts.body);
			if (body.shas) {
				const out = {};
				for (const s of body.shas) out[s] = blobStore.get(s);
				return json({ blobs: out });
			}
			const raw = Buffer.from(blobStore.get(body.sha), "base64");
			return json({ sha: body.sha, total: raw.length, offset: body.offset, data: raw.subarray(body.offset, body.offset + body.limit).toString("base64") });
		}
		if (u.pathname.endsWith("/commit")) {
			const change = JSON.parse(opts.body);
			for (const r of change.put ?? []) {
				const resolvedFiles = r.files.map((f) => {
					if (typeof f.data === "string") blobStore.set(f.sha256, f.data);
					return { ...f, data: f.data ?? blobStore.get(f.sha256) };
				});
				store.set(r.path, { ...r, files: resolvedFiles });
			}
			for (const p of change.delete ?? []) store.delete(p);
			head++;
			history.push({ rev: head, snap: new Map([...store.entries()].map(([k, v]) => [k, { ...v }])) });
			return json({ ok: true, revision: head });
		}
		const pathParam = u.searchParams.get("path");
		const localHash = u.searchParams.get("local_hash");
		const revParam = u.searchParams.get("revision");
		const curRev = revParam ? Number(revParam) : head;
		const curSnap = revParam ? (history.find((h) => h.rev === curRev)?.snap ?? new Map()) : store;
		const deleted = [];
		if (!pathParam && !revParam) {
			const seen = new Set();
			for (let i = history.length - 1; i >= 0; i--) {
				for (const [hp, hres] of history[i].snap.entries()) {
					if (!store.has(hp) && !seen.has(hp) && hres.kind === "skill") {
						seen.add(hp);
						deleted.push({ path: hp, last_hash: hres.hash, last_rev: history[i].rev });
					}
				}
			}
		}
		let localIsAncestor;
		if (pathParam && localHash) {
			localIsAncestor = history.some((h) => h.rev <= curRev && h.snap.get(pathParam)?.hash === localHash);
		}
		const list = [...curSnap.values()].map((r) => ({ ...r, files: r.files.map(({ data: _d, ...meta }) => meta) }));
		return json({
			id: "g1", name: GLOBAL_PROJECT_NAME, revision: curRev, resources: list, deleted,
			resource: pathParam ? curSnap.get(pathParam) ?? null : undefined,
			...(localIsAncestor !== undefined ? { local_is_ancestor: localIsAncestor } : {}),
		});
	};
	try {
		const commands = {};
		createResources({ server: "https://ferry.test", token: "tok" })({
			registerCommand: (n, def) => { commands[n] = def; },
			registerTool: () => {},
			sendMessage: () => {},
		});
		const makeCtx = () => ({
			cwd: proj, hasUI: true, reload: async () => {},
			ui: {
				select: async (title, options) => {
					if (title.startsWith("Skill 文件已更新")) return "取消";
					return options[0];
				},
				editor: async () => {},
				notify: (m) => notices.push(m),
			},
		});

		// 1. Upload hw-ppt, grill-me, old-clean to server (my-draft stays local-only).
		await commands.sync.handler("upload hw-ppt,grill-me,old-clean -g", makeCtx());
		assert.equal(head, 1);

		// 2. Another computer deletes grill-me & old-clean on server and deletes patent-samples/s1.txt from hw-ppt.
		const nextProj = project("del-sync-remote");
		file(nextProj, ".ferry/skills/hw-ppt/SKILL.md", "---\nname: hw-ppt\ndescription: Slides\n---\nv2\n");
		const hwV2 = collectResource(nextProj, ".ferry/skills/hw-ppt").resource;
		for (const f of hwV2.files) blobStore.set(f.sha256, f.data);
		store.set(".ferry/skills/hw-ppt", hwV2);
		store.delete(".ferry/skills/grill-me");
		store.delete(".ferry/skills/old-clean");
		head++;
		history.push({ rev: head, snap: new Map([...store.entries()].map(([k, v]) => [k, { ...v }])) });

		// Wipe local state.json to simulate a work PC without local baseline (e.g. unpacked from /sync web).
		rmSync(join(process.env.FERRY_HOME, "resource-sync"), { recursive: true, force: true });

		// 3. /sync status must flag grill-me and old-clean as server-deleted (and my-draft as never uploaded).
		await commands.sync.handler("status", makeCtx());
		assert.match(notices.at(-1), /grill-me：服务端已删除/);
		assert.match(notices.at(-1), /old-clean：服务端已删除/);
		assert.match(notices.at(-1), /my-draft：未上传到全局库/);

		// 4. /sync upload --all must NOT resurrect server-deleted grill-me / old-clean!
		// (Temporarily remove my-draft so upload --all has nothing valid to upload.)
		const draftDir = join(process.env.FERRY_HOME, "skills/my-draft");
		const draftBak = join(temp, "my-draft-bak");
		renameSync(draftDir, draftBak);
		await commands.sync.handler("upload --all -g", makeCtx());
		assert.equal(head, 2, "upload --all must not resurrect deleted skills");
		assert.match(notices.at(-1), /本机没有可上传的新改动|服务端已删除/);
		renameSync(draftBak, draftDir);

		// 5. /sync install --all cleanly fast-forwards hw-ppt (pruning empty patent-samples/), cleans grill-me & old-clean, preserves local.md & my-draft.
		await commands.sync.handler("install --all -g", makeCtx());
		assert.match(readFileSync(join(process.env.FERRY_HOME, "skills/hw-ppt/SKILL.md"), "utf8"), /v2/);
		assert.equal(existsSync(join(process.env.FERRY_HOME, "skills/hw-ppt/references/patent-samples")), false);
		assert.equal(existsSync(join(process.env.FERRY_HOME, "skills/grill-me/SKILL.md")), false);
		assert.equal(readFileSync(join(process.env.FERRY_HOME, "skills/grill-me/references/local.md"), "utf8"), "keep my private notes");
		assert.equal(existsSync(join(process.env.FERRY_HOME, "skills/old-clean")), false);
		assert.equal(existsSync(join(process.env.FERRY_HOME, "skills/my-draft/SKILL.md")), true);

		// 6. Leftover empty subdir in an already-synced skill is detected by /sync status and cleaned by /sync install --all.
		mkdirSync(join(process.env.FERRY_HOME, "skills/hw-ppt/references/leftover-empty"), { recursive: true });
		await commands.sync.handler("status", makeCtx());
		assert.match(notices.at(-1), /残留空目录/);
		await commands.sync.handler("install --all -g", makeCtx());
		assert.equal(existsSync(join(process.env.FERRY_HOME, "skills/hw-ppt/references/leftover-empty")), false);
	} finally { globalThis.fetch = originalFetch; }
});

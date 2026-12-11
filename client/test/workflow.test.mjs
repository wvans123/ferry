import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.FERRY_HOME = mkdtempSync(join(tmpdir(), "ferry-wf-home-"));
const { createFinishExtension, createGitWorktree, removeGitWorktree, validateJsonSchema } = await import("../lib/subagent.mjs");
const { discoverWorkflows, runWorkflow } = await import("../lib/workflow.mjs");

test("validateJsonSchema validates types, required fields, nested arrays, enums, and additionalProperties", () => {
	const schema = {
		type: "object",
		required: ["ok", "items"],
		additionalProperties: false,
		properties: {
			ok: { type: "boolean" },
			score: { type: "integer", minimum: 0, maximum: 10 },
			status: { enum: ["pass", "fail"] },
			items: { type: "array", minItems: 1, items: { type: "string", minLength: 2 } },
		},
	};
	assert.deepEqual(validateJsonSchema({ ok: true, score: 8, status: "pass", items: ["ab"] }, schema), []);
	const errs = validateJsonSchema({ ok: "yes", score: 12, status: "maybe", items: ["x"], extra: 1 }, schema);
	assert.ok(errs.some((e) => e.includes("$.ok")));
	assert.ok(errs.some((e) => e.includes("$.score")));
	assert.ok(errs.some((e) => e.includes("$.status")));
	assert.ok(errs.some((e) => e.includes("$.items[0]")));
	assert.ok(errs.some((e) => e.includes("$.extra")));
});

test("createFinishExtension validates tool input, parses stringified JSON when needed, and supports schema reset", async () => {
	const ext = createFinishExtension({ type: "array", items: { type: "string" } });
	let tool = null;
	let hook = null;
	ext.factory({
		registerTool: (t) => { tool = t; },
		on: (ev, h) => { if (ev === "before_agent_start") hook = h; },
	});
	const promptEv = { systemPromptOptions: { sections: {} } };
	hook(promptEv);
	assert.match(promptEv.systemPromptOptions.sections.ferry_finish, /"type": "array"/);

	await assert.rejects(() => tool.execute("1", { result: { wrong: true } }), /does not match required schema/);
	assert.equal(ext.state.done, false);

	// Stringified JSON array is accepted and parsed into an array
	await tool.execute("2", { result: '["a", "b"]' });
	assert.equal(ext.state.done, true);
	assert.deepEqual(ext.state.value, ["a", "b"]);

	ext.state.reset({ type: "boolean" });
	assert.equal(ext.state.done, false);
	await tool.execute("3", { result: true });
	assert.equal(ext.state.value, true);
});

test("runWorkflow executes top-level await, phase, log, parallel, pipeline, and args over localhost RPC", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "ferry-wf-cwd-"));
	const seen = [];
	const handlers = {
		async runOnce(spec) {
			seen.push(spec);
			if (spec.role === "Discover") {
				return { result: ["a.txt", "b.txt", "c.txt"], conversation_id: spec.handle_id };
			}
			// Simulate out-of-order completion to verify parallel() preserves input order
			const delay = spec.prompt.includes("a.txt") ? 60 : spec.prompt.includes("b.txt") ? 10 : 30;
			await new Promise((r) => setTimeout(r, delay));
			return { result: { file: spec.prompt.trim(), ok: true }, conversation_id: spec.handle_id };
		},
		async runTurn() { throw new Error("unexpected"); },
		closeHandle() {},
		disposeAll() {},
	};

	const script = `
phase("Discover")
files = await agent("find files", schema={"type": "array", "items": {"type": "string"}}, role="Discover")
log("found", len(files), args["tag"])

phase("Parallel")
res = await parallel(files, lambda f: agent(f, schema={"type": "object"}, role=f"Check {f}"))
ordered = [r["file"] for r in res]

phase("Pipeline")
seq = await pipeline(["x", "y"], lambda s: agent(s, schema={"type": "object"}))
log("done", len(seq))
{"ordered": ordered, "seq": [s["file"] for s in seq]}
`;
	const out = await runWorkflow({ script, description: "test fan-out", args: { tag: "3gpp" }, cwd, deps: { handlers } });
	assert.ok(out.logs.includes("=== Phase: Discover ==="));
	assert.ok(out.logs.includes("found 3 3gpp"));
	assert.ok(out.logs.includes("done 2"));
	assert.match(out.output, /'ordered': \['a\.txt', 'b\.txt', 'c\.txt'\]/);
	assert.match(out.output, /'seq': \['x', 'y'\]/);
	assert.equal(seen.length, 6);
});

test("runWorkflow supports stateful multi-turn agent handles and disposes them cleanly", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "ferry-wf-stateful-"));
	const turnsByHandle = new Map();
	const closed = [];
	const handlers = {
		async runOnce() { throw new Error("unexpected"); },
		async runTurn(spec) {
			const list = turnsByHandle.get(spec.handle_id) ?? [];
			list.push({ standing: spec.standing_prompt, prompt: spec.prompt, schema: spec.schema });
			turnsByHandle.set(spec.handle_id, list);
			if (list.length === 1) return { result: ["bug1", "bug2"], conversation_id: spec.handle_id };
			return { result: true, conversation_id: spec.handle_id };
		},
		closeHandle(id) { closed.push(id); },
		disposeAll() {},
	};
	const script = `
rev = agent("You are a strict reviewer.", role="Reviewer")
bugs = await rev("List bugs", {"type": "array", "items": {"type": "string"}})
ok = await rev(f"Fixed {bugs}. Good?", {"type": "boolean"})
rev.close()
(bugs, ok, rev.conversation_id is not None)
`;
	const out = await runWorkflow({ script, description: "stateful", cwd, deps: { handlers } });
	assert.equal(turnsByHandle.size, 1);
	const [[hid, turns]] = [...turnsByHandle.entries()];
	assert.equal(turns.length, 2);
	assert.equal(turns[0].standing, "You are a strict reviewer.");
	assert.ok(closed.includes(hid));
	assert.match(out.output, /\(\['bug1', 'bug2'\], True, True\)/);
});

test("runWorkflow propagates script/agent errors cleanly and disposes handles", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "ferry-wf-err-"));
	let disposed = false;
	const handlers = {
		async runOnce() { throw new Error("agent exploded"); },
		async runTurn() {},
		closeHandle() {},
		disposeAll() { disposed = true; },
	};
	await assert.rejects(
		() => runWorkflow({ script: 'await agent("boom")', description: "fail-test", cwd, deps: { handlers } }),
		/agent exploded/,
	);
	assert.equal(disposed, true);
});

test("discoverWorkflows finds saved scripts and project overrides user", () => {
	const proj = mkdtempSync(join(tmpdir(), "ferry-wf-proj-"));
	mkdirSync(join(process.env.FERRY_HOME, "workflows"), { recursive: true });
	mkdirSync(join(proj, ".ferry", "workflows"), { recursive: true });
	writeFileSync(join(process.env.FERRY_HOME, "workflows", "audit.py"), '"""User audit workflow."""\nlog("u")\n');
	writeFileSync(join(process.env.FERRY_HOME, "workflows", "shared.py"), '# User shared\nlog("u")\n');
	writeFileSync(join(proj, ".ferry", "workflows", "shared.py"), '"""Project shared workflow."""\nlog("p")\n');

	const list = discoverWorkflows(proj);
	const byName = Object.fromEntries(list.map((w) => [w.name, w]));
	assert.equal(byName.audit.scope, "user");
	assert.equal(byName.audit.description, "User audit workflow.");
	assert.equal(byName.shared.scope, "project");
	assert.equal(byName.shared.description, "Project shared workflow.");
});

test("createGitWorktree creates isolated detached worktree and removeGitWorktree cleans it up", () => {
	const repo = mkdtempSync(join(tmpdir(), "ferry-wt-repo-"));
	execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
	writeFileSync(join(repo, "hello.txt"), "v1\n");
	execFileSync("git", ["add", "hello.txt"], { cwd: repo, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

	const wt = createGitWorktree(repo, "parser");
	assert.ok(existsSync(join(wt.dir, "hello.txt")));
	writeFileSync(join(wt.dir, "hello.txt"), "v2-in-worktree\n");
	assert.equal(existsSync(join(repo, "hello.txt")), true);
	removeGitWorktree(wt.repoRoot, wt.dir);
	assert.equal(existsSync(wt.dir), false);
});

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.FERRY_HOME = mkdtempSync(join(tmpdir(), "ferry-swarm-home-"));
const {
	QUOTA_RE,
	SwarmBoard,
	SwarmRuntime,
	channelMentions,
	formatBranchSnapshot,
	formatStatus,
	memberSees,
	mentions,
	mentionsIn,
	resolveRoleSpec,
	validateWorkerName,
	verifierGuard,
} = await import("../lib/swarm.mjs");

test("mentions and channelMentions follow Antigravity word-boundary, prefix, @all, and @#channel rules", () => {
	assert.equal(mentions("@parser fix bug", "parser"), true);
	assert.equal(mentions("foo@parser.com", "parser"), false);
	assert.equal(mentions("@parser-extra hi", "parser"), false);
	assert.equal(mentions("@worker check this", "worker-1"), true);
	assert.equal(mentions("@worker-2 check this", "worker-1"), false);
	assert.equal(mentions("@all new contract", "anything"), true);

	assert.deepEqual(channelMentions("ask @#parser and @#ui not @#main or foo@#bad"), ["parser", "ui", "main"]);
	assert.equal(mentionsIn("@#parser ready?", "p1", ["parser"], (c) => c === "parser"), true);
	assert.equal(mentionsIn("@#parser ready?", "u1", ["ui"], (c) => c === "parser"), false);
	assert.equal(mentionsIn("@#parser ready?", "p1", ["parser"], () => false), false, "archived channel calls nobody");
	assert.equal(memberSees("main", []), true);
	assert.equal(memberSees("parser", ["parser"]), true);
	assert.equal(memberSees("parser", ["ui"]), false);
	assert.equal(memberSees("parser", ["*"]), true);

	assert.throws(() => validateWorkerName("coordinator"));
	assert.throws(() => validateWorkerName("all"));
	assert.throws(() => validateWorkerName("BadName"));
	assert.equal(validateWorkerName("parser-1"), "parser-1");
});

test("SwarmBoard persists board.jsonl and members.json and reloads cleanly", () => {
	const dir = mkdtempSync(join(tmpdir(), "ferry-board-"));
	const b = new SwarmBoard(dir, { id: "s1", title: "Parser rewrite" });
	b.createChannel("parser", "lexer and parser", "coordinator");
	b.addMember({ name: "p1", channels: ["parser"], added_by: "coordinator" });
	const e1 = b.post("coordinator", "@p1 own src/parser.js", { channel: "parser" });
	const e2 = b.post("p1", "@coordinator [done] tests green", { channel: "parser" });
	assert.equal(e2.seq, e1.seq + 1);
	assert.ok(existsSync(join(dir, "board.jsonl")));
	assert.ok(readFileSync(join(dir, "board.jsonl"), "utf8").includes("@p1 own src/parser.js"));

	const reloaded = SwarmBoard.load(dir);
	assert.equal(reloaded.title, "Parser rewrite");
	assert.equal(reloaded.head, b.head);
	assert.equal(reloaded.members.p1.last_post_seq, e2.seq);
	assert.match(formatStatus(reloaded), /Parser rewrite/);
});

test("SwarmRuntime wakes workers reactively on @mention, supports peer-to-peer handoff, and wakes coordinator", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "ferry-swarm-rt-"));
	const promptsSeen = { author: [], verifier: [] };
	const rt = new SwarmRuntime({ maxParallel: 4 }, {
		cwd,
		deps: {
			createWorkerRunner: async ({ name, runtime }) => ({
				prompt: async (msg) => {
					promptsSeen[name].push(msg);
					await new Promise((r) => setTimeout(r, 20));
					if (name === "author") {
						runtime.post("author", "@verifier please verify #1");
					} else if (name === "verifier") {
						runtime.post("verifier", "@coordinator [done] verified #1 and #2, all pass");
					}
				},
				dispose() {},
			}),
		},
	});
	try {
		rt.board.setTitle("Peer handoff test");
		await rt.addWorkers({ name: "verifier", brief: "Wait for @author and verify.", addedBy: "coordinator" });
		// Give verifier a moment to settle from initial brief (it posts to coordinator, wait — let's check both!)
		// Actually let's test explicit handoff cleanly: verifier only posts when woken by author!
	} finally {
		rt.dispose();
	}

	// Clean peer-to-peer scenario: verifier parks on initial brief, author wakes verifier, verifier wakes coordinator
	const log = [];
	const rt2 = new SwarmRuntime({ maxParallel: 4 }, {
		cwd,
		deps: {
			createWorkerRunner: async ({ name, runtime }) => {
				let turn = 0;
				return {
					prompt: async (msg) => {
						turn++;
						log.push(`${name}:t${turn}`);
						await new Promise((r) => setTimeout(r, 15));
						if (name === "author" && turn === 1) {
							runtime.post("author", "@verifier check my patch");
						} else if (name === "verifier" && turn === 2) {
							assert.match(msg, /check my patch/);
							runtime.post("verifier", "@coordinator [done] patch verified");
						}
					},
					dispose() {},
				};
			},
		},
	});
	try {
		await rt2.addWorkers({ name: "verifier", brief: "Stand by until @author pings you." });
		// Wait briefly for verifier's initial turn to park in waiting
		for (let i = 0; i < 40 && rt2.board.members.verifier.state !== "waiting"; i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		const before = rt2.board.head;
		await rt2.addWorkers({ name: "author", brief: "Implement feature and ping @verifier." });
		const woken = await rt2.waitForBoard("coordinator", { since: before, mentionsOnly: true, timeoutMs: 5000 });
		assert.equal(woken.stall, false);
		assert.ok(woken.posts.some((p) => p.agent === "verifier" && p.text.includes("[done] patch verified")));
		assert.deepEqual(log, ["verifier:t1", "author:t1", "verifier:t2"]);
	} finally {
		rt2.dispose();
	}
});

test("SwarmRuntime detects deadlock/stall when all workers park without mentioning coordinator", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "ferry-swarm-stall-"));
	const rt = new SwarmRuntime({ maxParallel: 3 }, {
		cwd,
		deps: {
			createWorkerRunner: async ({ name, runtime }) => ({
				prompt: async () => {
					await new Promise((r) => setTimeout(r, 25));
					// Posts a result addressed to nobody (forgot @coordinator!)
					runtime.post(name, "finished quietly without mention");
				},
				dispose() {},
			}),
		},
	});
	try {
		const before = rt.board.head;
		await rt.addWorkers({ name: "silent", brief: "Do work." });
		const res = await rt.waitForBoard("coordinator", { since: before, mentionsOnly: true, timeoutMs: 5000 });
		assert.equal(res.stall, true);
		assert.match(res.note, /waiting and none are working/);
		assert.ok(res.posts.some((p) => p.text.includes("finished quietly")));
	} finally {
		rt.dispose();
	}
});

test("SwarmRuntime supports sharded tasks spawning and group kill", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "ferry-swarm-shard-"));
	const rt = new SwarmRuntime({ maxParallel: 4 }, {
		cwd,
		deps: {
			createWorkerRunner: async () => ({ prompt: async () => {}, dispose() {} }),
		},
	});
	try {
		const added = await rt.addWorkers({ name: "audit", brief: "Audit module.", tasks: ["modA", "modB"] });
		assert.deepEqual(added.map((a) => a.name), ["audit-1", "audit-2"]);
		const killed = rt.kill("audit", "coordinator");
		assert.deepEqual(killed.sort(), ["audit-1", "audit-2"]);
		assert.equal(rt.board.members["audit-1"].killed, true);
	} finally {
		rt.dispose();
	}
});

test("resolveRoleSpec and verifierGuard enforce role specialization and custom .ferry/agents roles", () => {
	const cwd = mkdtempSync(join(tmpdir(), "ferry-swarm-roles-"));
	mkdirSync(join(cwd, ".ferry", "agents"), { recursive: true });
	writeFileSync(
		join(cwd, ".ferry", "agents", "spec-auditor.md"),
		"---\nname: spec-auditor\ndescription: Audits 3GPP specs\ntools: read, grep\nmodel: sonnet\n---\nCheck every clause carefully.\n",
		"utf8",
	);

	const v = resolveRoleSpec("verifier", cwd);
	assert.equal(v.role, "verifier");
	assert.equal(v.readOnlyWriteGuard, true);
	assert.ok(v.toolsOverride.includes("bash"));
	assert.ok(!v.toolsOverride.includes("write"));
	assert.ok(!v.toolsOverride.includes("edit"));

	const exp = resolveRoleSpec("explorer", cwd);
	assert.equal(exp.role, "explorer");
	assert.equal(exp.agent, "explore");
	assert.equal(exp.readOnlyWriteGuard, true);

	const res = resolveRoleSpec("researcher", cwd);
	assert.equal(res.role, "researcher");
	assert.equal(res.agent, "research");

	const custom = resolveRoleSpec("spec-auditor", cwd);
	assert.equal(custom.role, "spec-auditor");
	assert.equal(custom.defaultModel, "sonnet");
	assert.deepEqual(custom.toolsOverride, ["read", "grep"]);
	assert.match(custom.extraPrompt, /Check every clause/);

	assert.throws(() => resolveRoleSpec("nonexistent-role", cwd), /Unknown swarm role/);

	// Verify verifierGuard blocks file writers and allows read/bash
	let handler = null;
	verifierGuard("qa")({ on: (ev, fn) => { if (ev === "tool_call") handler = fn; } });
	assert.equal(handler({ toolName: "read" }), undefined);
	assert.equal(handler({ toolName: "bash" }), undefined);
	const blocked = handler({ toolName: "edit" });
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason, /role "verifier"/);
	assert.equal(handler({ toolName: "write" })?.block, true);
	assert.equal(handler({ toolName: "office_edit" })?.block, true);
});

test("SwarmRuntime supports warm-context fork from coordinator and worker, quota detection, and inspectWorker", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "ferry-swarm-fork-"));
	const seenPrompts = new Map();
	const rt = new SwarmRuntime({ maxParallel: 4 }, {
		cwd,
		deps: {
			getCoordinatorBranch: () => [
				{ type: "message", message: { role: "user", content: "Fix auth token refresh race in src/auth.mjs" } },
				{ type: "message", message: { role: "assistant", content: "Found race condition at line 42 of src/auth.mjs." } },
			],
			createWorkerRunner: async ({ name, runtime }) => ({
				prompt: async (msg) => {
					seenPrompts.set(name, msg);
					await new Promise((r) => setTimeout(r, 15));
					if (name === "quota-hit") {
						throw new Error("HTTP 429 RESOURCE_EXHAUSTED: model quota exceeded");
					}
					runtime.post(name, `@coordinator [done] handled ${name}`);
				},
				dispose() {},
			}),
		},
	});
	try {
		assert.equal(QUOTA_RE.test("429 Too Many Requests"), true);
		assert.equal(QUOTA_RE.test("RESOURCE_EXHAUSTED"), true);
		assert.equal(QUOTA_RE.test("SyntaxError: unexpected token"), false);

		const snap = formatBranchSnapshot([
			{ type: "message", message: { role: "user", content: "hello" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "world" }] } },
		]);
		assert.match(snap, /User: hello/);
		assert.match(snap, /Assistant: world/);

		// Fork from coordinator with verifier role (read-only role forces workspace=inherit even if share requested)
		const added = await rt.addWorkers({
			name: "qa",
			role: "verifier",
			fork: "coordinator",
			workspace: "share",
			brief: "Verify the auth fix.",
		});
		assert.equal(added[0].role, "verifier");
		assert.equal(added[0].workspace, "inherit");
		assert.equal(added[0].forked_from, "coordinator");

		for (let i = 0; i < 40 && rt.board.members.qa.state !== "waiting"; i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.match(seenPrompts.get("qa"), /<forked_context from="coordinator">/);
		assert.match(seenPrompts.get("qa"), /line 42 of src\/auth\.mjs/);

		// Write a transcript for qa and fork another worker from qa
		mkdirSync(join(rt.board.dir, "workers"), { recursive: true });
		writeFileSync(rt.board.members.qa.transcript, "# QA\nVerified race condition test passes.\n", "utf8");
		await rt.addWorkers({ name: "doc", role: "author", fork: "qa", brief: "Update docs." });
		for (let i = 0; i < 40 && rt.board.members.doc.state !== "waiting"; i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.match(seenPrompts.get("doc"), /<forked_context from="qa">/);
		assert.match(seenPrompts.get("doc"), /Verified race condition test passes/);

		// inspectWorker returns transcript content & metadata
		const inspected = rt.inspectWorker("qa", 20);
		assert.match(inspected, /Worker "qa" \(role=verifier/);
		assert.match(inspected, /Verified race condition test passes/);

		// Unknown fork target throws clearly
		await assert.rejects(() => rt.addWorkers({ name: "bad", fork: "ghost", brief: "Hi" }), /unknown member "ghost"/i);

		// Quota error posts [quota] to @coordinator and records last_error
		await rt.addWorkers({ name: "quota-hit", brief: "Run check." });
		for (let i = 0; i < 40 && rt.board.members["quota-hit"].state !== "waiting"; i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(rt.board.posts.some((p) => p.agent === "quota-hit" && p.text.includes("@coordinator [quota]")));
		assert.match(rt.board.members["quota-hit"].last_error, /RESOURCE_EXHAUSTED/);
		assert.match(formatStatus(rt.board), /verifier/);
		assert.match(formatStatus(rt.board), /err="/);
	} finally {
		rt.dispose();
	}
});

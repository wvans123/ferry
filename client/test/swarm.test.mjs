import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.FERRY_HOME = mkdtempSync(join(tmpdir(), "ferry-swarm-home-"));
const {
	SwarmBoard,
	SwarmRuntime,
	channelMentions,
	formatStatus,
	memberSees,
	mentions,
	mentionsIn,
	validateWorkerName,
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

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFalsifierPrompt, createBoost, evaluateFalsification, FALSIFIER_SCHEMA } from "../lib/boost.mjs";
import { validateJsonSchema } from "../lib/subagent.mjs";

test("evaluateFalsification enforces the regression ratchet even when LLM returns pass", () => {
	const ok = evaluateFalsification({
		verdict: "pass",
		summary: "All edge cases held.",
		checks_run: [{ check: "npm test", passed: true, detail: "10/10" }],
		counterexamples: [{ title: "Minor typo in comment", severity: "low", reproduction: "line 5", expected: "a", actual: "b" }],
	});
	assert.equal(ok.verdict, "pass");
	assert.equal(ok.overridden, false);

	const failedCheck = evaluateFalsification({
		verdict: "pass",
		summary: "Looks good",
		checks_run: [{ check: "pytest", passed: false, detail: "1 failed" }],
		counterexamples: [],
	});
	assert.equal(failedCheck.verdict, "fail");
	assert.equal(failedCheck.overridden, true);

	const blockingCx = evaluateFalsification({
		verdict: "pass",
		summary: "Almost good",
		checks_run: [{ check: "pytest", passed: true, detail: "ok" }],
		counterexamples: [{ title: "Race condition", severity: "high", reproduction: "2 concurrent calls", expected: "atomic", actual: "corrupted" }],
	});
	assert.equal(blockingCx.verdict, "fail");
	assert.equal(blockingCx.overridden, true);
});

test("FALSIFIER_SCHEMA validates structured verdicts cleanly", () => {
	assert.deepEqual(validateJsonSchema({
		verdict: "fail",
		summary: "Found empty-input crash",
		checks_run: [{ check: "node --test", passed: true, detail: "ok" }],
		counterexamples: [{ title: "Empty string", severity: "critical", reproduction: "parse('')", expected: "null", actual: "TypeError" }],
	}, FALSIFIER_SCHEMA), []);
});

test("boost tool runs frame -> submit(fail) -> submit(pass), raises/restores thinking, and guards early settle", async () => {
	let thinking = "medium";
	const tools = new Map();
	const handlers = {};
	const commands = {};
	let activeTools = ["read", "edit", "boost_falsify"];
	let calls = 0;

	const cfg = { boostMaxRounds: 3 };
	const fakeRunner = async ({ prompt, thinkingLevel }) => {
		calls++;
		assert.equal(thinkingLevel, "high");
		assert.match(prompt, /Race condition/);
		if (calls === 1) {
			return {
				result: {
					verdict: "fail",
					summary: "Missed lock on retry path",
					checks_run: [{ check: "unit test", passed: true, detail: "ok" }],
					counterexamples: [{ title: "Retry double-write", severity: "high", reproduction: "call retry twice", expected: "1 write", actual: "2 writes" }],
				},
			};
		}
		assert.match(prompt, /Retry double-write/);
		return {
			result: {
				verdict: "pass",
				summary: "Could not break candidate.",
				checks_run: [{ check: "unit test", passed: true, detail: "ok" }],
				counterexamples: [],
			},
		};
	};

	const pi = {
		getThinkingLevel: () => thinking,
		setThinkingLevel: (l) => { thinking = l; },
		getActiveTools: () => activeTools,
		setActiveTools: (t) => { activeTools = t; },
		appendEntry() {},
		registerTool: (t) => tools.set(t.name, t),
		registerCommand: (n, c) => { commands[n] = c; },
		on: (ev, h) => { handlers[ev] = h; },
		sendUserMessage() {},
	};

	createBoost(cfg, { runStructuredAgent: fakeRunner })(pi);
	const ctx = { hasUI: false, cwd: process.cwd() };
	handlers.session_start({}, ctx);
	assert.equal(activeTools.includes("boost_falsify"), false, "hidden outside /boost");

	await commands.boost.handler("Fix race condition in queue", ctx);
	assert.equal(thinking, "high");
	assert.equal(activeTools.includes("boost_falsify"), true);

	// Early settle before verification is bounced back
	const bounce = handlers.agent_before_settle({ outcome: "completed" }, ctx);
	assert.equal(bounce.continue, true);

	const tool = tools.get("boost_falsify");
	await tool.execute("1", { action: "frame", hypothesis: "Race condition on shared counter", checks: ["unit test"] }, undefined, undefined, ctx);
	const r1 = await tool.execute("2", { action: "submit", candidate_summary: "Added mutex", changed_files: ["queue.mjs"] }, undefined, undefined, ctx);
	assert.equal(r1.details.verdict, "fail");
	assert.match(r1.content[0].text, /Retry double-write/);
	assert.equal(thinking, "high", "still high during active boost");

	const r2 = await tool.execute("3", { action: "submit", candidate_summary: "Guarded retry path too", changed_files: ["queue.mjs"] }, undefined, undefined, ctx);
	assert.equal(r2.details.verdict, "pass");
	assert.equal(thinking, "medium", "restored original thinking level");
	assert.equal(activeTools.includes("boost_falsify"), false, "deactivated after verification");
	assert.equal(handlers.agent_before_settle({ outcome: "completed" }, ctx), undefined);
});

test("buildFalsifierPrompt includes problem, checks, and prior rounds", () => {
	const p = buildFalsifierPrompt(
		{ problem: "Deadlock", hypothesis: "Lock order", checks: ["pytest"], round: 1, maxRounds: 4, history: [{ round: 1, verdict: "fail", summary: "Still deadlocks", counterexamples: [{ title: "A-B vs B-A" }] }] },
		{ candidate_summary: "Sorted lock ids", changed_files: ["lock.py"], evidence: "passed 100 runs" },
	);
	assert.match(p, /Deadlock/);
	assert.match(p, /Lock order/);
	assert.match(p, /A-B vs B-A/);
	assert.match(p, /lock\.py/);
});

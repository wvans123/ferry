import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	AUDIT_SCHEMA,
	createTeamwork,
	evaluateAudit,
	listCampaigns,
	loadCampaign,
	nextReadyMilestone,
	validateMilestones,
} from "../lib/teamwork.mjs";
import { validateJsonSchema } from "../lib/subagent.mjs";

test("validateMilestones detects duplicates, unknown deps, missing criteria, and cycles", () => {
	assert.throws(() => validateMilestones([]), /At least one/);
	assert.throws(() => validateMilestones([{ id: "M1", title: "A", criteria: [] }]), /acceptance criterion/);
	assert.throws(() => validateMilestones([{ id: "M1", title: "A", depends_on: ["M9"], criteria: ["ok"] }]), /unknown milestone/);
	assert.throws(() => validateMilestones([
		{ id: "M1", title: "A", depends_on: ["M2"], criteria: ["ok"] },
		{ id: "M2", title: "B", depends_on: ["M1"], criteria: ["ok"] },
	]), /cycle/);

	validateMilestones([
		{ id: "M1", title: "Base", depends_on: [], criteria: ["c1"] },
		{ id: "M2", title: "Next", depends_on: ["M1"], criteria: ["c2"] },
	]);
	const ready = nextReadyMilestone([
		{ id: "M1", status: "done", depends_on: [] },
		{ id: "M2", status: "pending", depends_on: ["M1"] },
		{ id: "M3", status: "pending", depends_on: ["M2"] },
	]);
	assert.equal(ready.id, "M2");
});

test("evaluateAudit strictly rejects unmet criteria, missing criteria, or blockers even if LLM says pass", () => {
	const m = { id: "M1", criteria: ["tests pass", "docs updated"] };
	const pass = evaluateAudit({
		verdict: "pass",
		summary: "All good",
		criteria_results: [
			{ criterion: "tests pass", met: true, evidence: "10/10" },
			{ criterion: "docs updated", met: true, evidence: "README.md" },
		],
		blockers: [],
		next_actions: [],
	}, m);
	assert.equal(pass.verdict, "pass");
	assert.deepEqual(validateJsonSchema({
		verdict: "pass", summary: "ok",
		criteria_results: [{ criterion: "a", met: true, evidence: "e" }],
		blockers: [], next_actions: [],
	}, AUDIT_SCHEMA), []);

	const missing = evaluateAudit({
		verdict: "pass",
		summary: "Checked 1 of 2",
		criteria_results: [{ criterion: "tests pass", met: true, evidence: "10/10" }],
		blockers: [],
		next_actions: [],
	}, m);
	assert.equal(missing.verdict, "fail");
	assert.equal(missing.overridden, true);

	const blocked = evaluateAudit({
		verdict: "pass",
		summary: "Minor blocker",
		criteria_results: [
			{ criterion: "tests pass", met: true, evidence: "10/10" },
			{ criterion: "docs updated", met: true, evidence: "ok" },
		],
		blockers: ["CI red on Windows"],
		next_actions: ["fix path"],
	}, m);
	assert.equal(blocked.verdict, "fail");
});

test("teamwork lifecycle: init_brief -> audit fail -> audit pass unlocks M2 -> completion persists on disk", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "ferry-tw-proj-"));
	const tools = new Map();
	const handlers = {};
	const commands = {};
	let activeTools = ["read", "teamwork_update"];
	const notices = [];
	const sentMsgs = [];
	let auditCall = 0;

	const fakeRunner = async ({ prompt }) => {
		auditCall++;
		if (auditCall === 1) {
			assert.match(prompt, /BRIEF/);
			return {
				result: {
					verdict: "fail",
					summary: "Missing edge-case test",
					criteria_results: [{ criterion: "Unit tests green", met: false, evidence: "test_edge missing" }],
					blockers: ["test_edge missing"],
					next_actions: ["add test_edge"],
				},
			};
		}
		return {
			result: {
				verdict: "pass",
				summary: "Verified cleanly",
				criteria_results: [{ criterion: "ok", met: true, evidence: "all tests passed" }],
				blockers: [],
				next_actions: [],
			},
		};
	};

	const pi = {
		getActiveTools: () => activeTools,
		setActiveTools: (t) => { activeTools = t; },
		registerTool: (t) => tools.set(t.name, t),
		registerCommand: (n, c) => { commands[n] = c; },
		on: (ev, h) => { handlers[ev] = h; },
		sendUserMessage: (m) => sentMsgs.push(m),
	};

	const cfg = { phone: (t, b) => notices.push(`${t}: ${b}`) };
	createTeamwork(cfg, { runStructuredAgent: fakeRunner })(pi);
	const ctx = { hasUI: false, cwd };
	handlers.session_start({}, ctx);
	assert.equal(activeTools.includes("teamwork_update"), false);

	await commands.teamwork.handler("Migrate module X", ctx);
	assert.equal(activeTools.includes("teamwork_update"), true);
	assert.equal(sentMsgs.length, 1);

	const tool = tools.get("teamwork_update");
	const init = await tool.execute("1", {
		action: "init_brief",
		slug: "migrate-x",
		title: "Migrate X",
		brief: "# Brief\nMigrate X safely.",
		milestones: [
			{ id: "M1", title: "Core", goal: "Build core", depends_on: [], strategy: "boost", criteria: ["Unit tests green"] },
			{ id: "M2", title: "Cutover", goal: "Switch callers", depends_on: ["M1"], strategy: "swarm", criteria: ["Integration green"] },
		],
	}, undefined, undefined, ctx);
	assert.equal(init.details.active_milestone, "M1");
	assert.ok(existsSync(join(init.details.dir, "BRIEF.md")));

	// Cannot skip ahead to M2 before M1 passes
	await assert.rejects(() => tool.execute("2", { action: "start_milestone", milestone_id: "M2" }, undefined, undefined, ctx), /not done yet/);

	// First submit fails Audit Gate
	const f1 = await tool.execute("3", { action: "submit_milestone", milestone_id: "M1", summary: "Done v1" }, undefined, undefined, ctx);
	assert.equal(f1.details.verdict, "fail");

	// Second submit passes M1 and unlocks M2
	const p1 = await tool.execute("4", { action: "submit_milestone", milestone_id: "M1", summary: "Added test_edge" }, undefined, undefined, ctx);
	assert.equal(p1.details.verdict, "pass");
	assert.equal(p1.details.next, "M2");

	// Pause and resume from disk
	await commands.teamwork.handler("pause", ctx);
	assert.equal(listCampaigns(cwd).length, 1);
	await commands.teamwork.handler("resume migrate-x", ctx);
	assert.equal(sentMsgs.length, 2);
	assert.match(sentMsgs[1], /active milestone M2/);

	// Submit M2 -> campaign completes
	const p2 = await tool.execute("5", { action: "submit_milestone", milestone_id: "M2", summary: "Switched all callers" }, undefined, undefined, ctx);
	assert.equal(p2.details.completed, true);
	const saved = loadCampaign(init.details.dir);
	assert.equal(saved.state.status, "completed");
	assert.match(readFileSync(join(init.details.dir, "LOG.md"), "utf8"), /COMPLETED/);
	assert.ok(notices.some((n) => n.includes("Teamwork completed")));
});

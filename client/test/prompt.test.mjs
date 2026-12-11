import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.FERRY_HOME = mkdtempSync(join(tmpdir(), "ferry-prompt-home-"));
const { createPrompt } = await import("../lib/prompt.mjs");

/** The system prompt Ferry writes for the main agent, or for a subagent. */
function promptOf(opts) {
	let handler;
	createPrompt({}, opts)({ on: (name, fn) => name === "before_agent_start" && (handler = fn) });
	const o = { contextFiles: [], selectedTools: ["read", "bash"], hiddenTools: [], toolSnippets: { read: "Read files" },
		toolGuidelines: {}, promptGuidelines: [], sections: {}, cwd: process.cwd() };
	handler({ systemPromptOptions: o }, { cwd: process.cwd() });
	return o.customPrompt;
}

test("the main agent says what it does while it works; both agents batch calls, act and keep the user's files", () => {
	const main = promptOf();
	const sub = promptOf({ subagent: true });
	assert.match(main, /# While you work/);
	assert.match(main, /Before the first tool call, say in one sentence/);
	assert.match(main, /Some messages come from Ferry, not the user/);
	assert.doesNotMatch(sub, /# While you work/);
	for (const p of [main, sub]) {
		assert.match(p, /make them in the same reply/);
		assert.match(p, /Every reply you send re-reads the whole conversation/);
		assert.match(p, /into one command, separated by `; echo ---;`/);
		assert.match(p, /Send the update together with the next tool call/);
		assert.match(p, /Do not check on it with job_output or short sleeps/);
		assert.match(p, /Once you know enough to act, act/);
		assert.match(p, /align with the user via ask_user/);
		assert.match(p, /Prefer dedicated tools/);
		assert.match(p, /outline: true/);
		assert.match(p, /Write clear, human prose \(no AI tone\)/);
		assert.match(p, /赋能 \/ 赋智 \/ 闭环/);
		assert.match(p, /Once checks pass, stop immediately/);
		assert.match(p, /belong to the user/);
		assert.match(p, /The final reply must make sense on its own/);
		assert.match(p, /Prioritize technical accuracy and truth over agreeing with the user/);
		assert.match(p, /trace symbol definitions, callers, and cross-references/);
		assert.match(p, /Never loop more than 3 times fixing the same/);
		assert.match(p, /Leave unrelated pre-existing failures untouched/);
	}
});

test("web prompt instructs immediate follow-through on cross-host web_fetch redirects", () => {
	let handler;
	createPrompt({}, {})({ on: (name, fn) => name === "before_agent_start" && (handler = fn) });
	const o = { contextFiles: [], selectedTools: ["read", "web_fetch", "web_search"], hiddenTools: [],
		toolSnippets: { read: "Read files", web_fetch: "Fetch URL" }, toolGuidelines: {}, promptGuidelines: [],
		sections: {}, cwd: process.cwd() };
	handler({ systemPromptOptions: o }, { cwd: process.cwd() });
	assert.match(o.customPrompt, /redirect to another host or canonical URL, immediately fetch the target URL/);
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.FERRY_HOME = mkdtempSync(join(tmpdir(), "ferry-mem-"));
const { _runMemory, loadIndex, memorySection, scopeDir } = await import("../lib/memory.mjs");
const cwd = mkdtempSync(join(tmpdir(), "ferry-memcwd-"));
const save = (content, extra = {}) => _runMemory({ action: "save", scope: "user", name: "db", content, ...extra }, cwd);
const onDisk = () => readFileSync(join(scopeDir("user", cwd), "db.md"), "utf8");

test("saving under an existing name keeps the old content and returns it", () => {
	assert.match(save("Old: tests use the real database. Port 5433.").content[0].text, /Saved user memory "db"/);
	const r = save("New: tests use mocks.");
	assert.match(r.content[0].text, /nothing was saved/);
	assert.match(r.content[0].text, /Port 5433/);
	assert.match(r.content[0].text, /replace: true/);
	assert.match(onDisk(), /Port 5433/);
});

test("identical content is a no-op, replace: true overwrites", () => {
	assert.match(save("Old: tests use the real database. Port 5433.").content[0].text, /nothing to do/);
	assert.match(save("Merged: real database, port 5433, but mocks for the mailer.", { replace: true }).content[0].text, /Saved user memory "db"/);
	assert.match(onDisk(), /Merged/);
	assert.doesNotMatch(onDisk(), /Old:/);
});

test("the guide asks for confirmed approaches with Why / How to apply, merging, absolute dates and checking names", () => {
	const s = memorySection(cwd);
	assert.match(s, /confirms a non-obvious way of working/);
	assert.match(s, /"Why:" line .* "How to apply:" line/);
	assert.match(s, /look in the index for a memory that already covers the point/);
	assert.match(s, /absolute dates/);
	assert.match(s, /check that it still exists/);
	assert.match(s, /save what was non-obvious about it/);
	assert.doesNotMatch(s, /[^\n]\n {2}/, "wrapped lines are joined");
});

test("a memory file gets an updated date, a read shows its age, pinned and other header lines survive a replace", () => {
	const today = new Date().toLocaleDateString("sv-SE");
	assert.match(onDisk(), new RegExp(`^---\\nupdated: ${today}\\n---\\nMerged`));
	assert.match(_runMemory({ action: "read", scope: "user", name: "db" }, cwd).content[0].text, new RegExp(`^\\(updated ${today}, today\\)\\n\\nMerged`));
	const file = join(scopeDir("user", cwd), "db.md");
	writeFileSync(file, "---\nupdated: 2026-01-02\npinned: true\ntype: feedback\n---\nPinned text\n");
	assert.match(save("Pinned text").content[0].text, /nothing to do/, "the header is not part of the content");
	save("Pinned text, merged", { replace: true });
	assert.match(onDisk(), new RegExp(`updated: ${today}\\npinned: true\\ntype: feedback\\n---\\nPinned text, merged`));
	writeFileSync(join(scopeDir("user", cwd), "old.md"), "An old memory without a header\n");
	const tenDays = new Date(Date.now() - 10 * 86400_000);
	utimesSync(join(scopeDir("user", cwd), "old.md"), tenDays, tenDays);
	assert.match(_runMemory({ action: "read", scope: "user", name: "old" }, cwd).content[0].text, /, 10 days ago\)\n\nAn old memory/);
});

test("a full index: new lines go first so they are loaded, and the model is told to merge", () => {
	const c2 = mkdtempSync(join(tmpdir(), "ferry-memfull-"));
	const dir = scopeDir("project", c2);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "MEMORY.md"), Array.from({ length: 210 }, (_, i) => `- [old-${i}](old-${i}.md): old note ${i}`).join("\n"));
	_runMemory({ action: "save", scope: "project", name: "fresh", description: "the newest note", content: "Fresh." }, c2);
	const idx = loadIndex(dir);
	assert.match(idx.split("\n")[0], /\[fresh\]/);
	assert.match(idx, /index cut at 200 lines: the oldest memories are not shown/);
	assert.match(memorySection(c2), /This index is nearly full: 211 lines/);
	assert.doesNotMatch(memorySection(cwd), /nearly full/);
	_runMemory({ action: "save", scope: "project", name: "old-5", description: "changed", content: "Old five, updated." }, c2);
	assert.match(loadIndex(dir).split("\n")[0], /\[old-5\]\(old-5\.md\): changed/, "an updated memory moves to the top");
});

test("memory supports type, tags, and full-body search across scopes even beyond 200-line index limit", () => {
	const c3 = mkdtempSync(join(tmpdir(), "ferry-memsearch-"));
	_runMemory({
		action: "save",
		scope: "user",
		name: "sa2-conventions",
		type: "feedback",
		tags: ["3gpp", "sa2", "tokens"],
		description: "Keep SA2 research token-efficient",
		content: "Use pick.py --exact to verify clause 5.2.3 numbers locally before web_fetch.\nWhy: saves tokens.",
	}, c3);
	_runMemory({
		action: "save",
		scope: "project",
		name: "ci-quirk",
		type: "project",
		tags: "windows, pytest",
		description: "Pass --basetemp on Windows",
		content: "Always pass --basetemp to pytest on Windows to avoid WinError 5.",
	}, c3);

	assert.match(loadIndex(scopeDir("user", c3)), /\[sa2-conventions\]\(sa2-conventions\.md\) \[feedback\]: Keep SA2 research token-efficient/);
	const readOut = _runMemory({ action: "read", scope: "user", name: "sa2-conventions" }, c3).content[0].text;
	assert.match(readOut, /type: feedback; tags: 3gpp, sa2, tokens/);

	// Search by body text + tag across both scopes
	const r1 = _runMemory({ action: "search", query: "5.2.3 sa2" }, c3).content[0].text;
	assert.match(r1, /\[sa2-conventions\]/);
	assert.match(r1, /clause 5\.2\.3/);
	assert.doesNotMatch(r1, /\[ci-quirk\]/);

	// Search filtered by scope & type
	const r2 = _runMemory({ action: "search", scope: "project", type: "project", query: "basetemp" }, c3).content[0].text;
	assert.match(r2, /\[ci-quirk\]/);
	assert.match(r2, /WinError 5/);

	const r3 = _runMemory({ action: "search", query: "nonexistent-needle-xyz" }, c3).content[0].text;
	assert.match(r3, /No memories matched/);
});

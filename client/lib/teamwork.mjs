// Long-horizon milestone-governed campaign engine (`/teamwork`).
//
// Complements `/swarm` (parallel multi-file execution), `/run-workflow` (deterministic scripted pipelines),
// and `/boost` (depth-first adversarial bug/logic solving) with persistent multi-milestone governance:
// 1. Scoping interview -> writes `.ferry/teamwork/<slug>/BRIEF.md` and `MILESTONES.json`.
// 2. Executes milestones in DAG dependency order (each milestone may use direct edits, /swarm, run_workflow, or /boost).
// 3. Independent Audit Gate verifies every milestone against BRIEF.md criteria before unlocking dependents.
// 4. Persists all state on disk so long campaigns survive restarts and `/teamwork resume`.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { projectRoot } from "./resources.mjs";
import { steerState } from "./steer.mjs";

const TEAMWORK_SKILL = fileURLToPath(new URL("../skills/teamwork/SKILL.md", import.meta.url));
export const TEAMWORK_TOOLS = ["teamwork_update"];
const MAX_AUDIT_ATTEMPTS = 3;

export const AUDIT_SCHEMA = {
	type: "object",
	required: ["verdict", "summary", "criteria_results", "blockers", "next_actions"],
	properties: {
		verdict: { enum: ["pass", "fail"] },
		summary: { type: "string" },
		criteria_results: {
			type: "array",
			items: {
				type: "object",
				required: ["criterion", "met", "evidence"],
				properties: {
					criterion: { type: "string" },
					met: { type: "boolean" },
					evidence: { type: "string" },
				},
			},
		},
		blockers: { type: "array", items: { type: "string" } },
		next_actions: { type: "array", items: { type: "string" } },
	},
};

export function teamworkRoot(cwd = process.cwd()) {
	return join(projectRoot(cwd) || cwd, ".ferry", "teamwork");
}

export function slugify(text) {
	return String(text ?? "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}_-]+/gu, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40) || `campaign-${Date.now().toString(36)}`;
}

function atomicJson(file, obj) {
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
	renameSync(tmp, file);
}

/** Validate milestone DAG: unique IDs, existing dependencies, acyclic, non-empty criteria. */
export function validateMilestones(milestones) {
	if (!Array.isArray(milestones) || !milestones.length) {
		throw new Error("At least one milestone is required.");
	}
	const ids = new Set();
	for (const m of milestones) {
		if (!m?.id || !String(m.id).trim()) throw new Error("Every milestone must have a non-empty id.");
		if (ids.has(m.id)) throw new Error(`Duplicate milestone id "${m.id}".`);
		ids.add(m.id);
		if (!m.title || !String(m.title).trim()) throw new Error(`Milestone "${m.id}" requires a title.`);
		if (!Array.isArray(m.criteria) || !m.criteria.length) {
			throw new Error(`Milestone "${m.id}" requires at least one checkable acceptance criterion.`);
		}
	}
	for (const m of milestones) {
		for (const dep of m.depends_on ?? []) {
			if (!ids.has(dep)) throw new Error(`Milestone "${m.id}" depends on unknown milestone "${dep}".`);
			if (dep === m.id) throw new Error(`Milestone "${m.id}" cannot depend on itself.`);
		}
	}
	// Cycle detection (Kahn / DFS)
	const byId = new Map(milestones.map((m) => [m.id, m]));
	const color = new Map(); // 0=unvisited, 1=visiting, 2=visited
	const visit = (id) => {
		color.set(id, 1);
		for (const dep of byId.get(id).depends_on ?? []) {
			const c = color.get(dep) ?? 0;
			if (c === 1) throw new Error(`Milestone dependency cycle involving "${id}" and "${dep}".`);
			if (c === 0) visit(dep);
		}
		color.set(id, 2);
	};
	for (const m of milestones) {
		if ((color.get(m.id) ?? 0) === 0) visit(m.id);
	}
}

/** Return the first pending milestone whose dependencies are all `done`. */
export function nextReadyMilestone(milestones) {
	const done = new Set(milestones.filter((m) => m.status === "done").map((m) => m.id));
	return milestones.find((m) => m.status === "pending" && (m.depends_on ?? []).every((d) => done.has(d))) ?? null;
}

/** Deterministic Audit Gate: overrides `pass` to `fail` if any criterion is unmet, missing, or blockers exist. */
export function evaluateAudit(raw, milestone) {
	const results = Array.isArray(raw?.criteria_results) ? raw.criteria_results : [];
	const blockers = Array.isArray(raw?.blockers) ? raw.blockers.filter(Boolean) : [];
	const nextActions = Array.isArray(raw?.next_actions) ? raw.next_actions.filter(Boolean) : [];
	const unmet = results.filter((r) => !r.met);
	const expectedCount = (milestone?.criteria ?? []).length;
	const missingCriteria = expectedCount > 0 && results.length < expectedCount;
	const verdict = (raw?.verdict === "pass" && unmet.length === 0 && blockers.length === 0 && !missingCriteria) ? "pass" : "fail";
	const overridden = raw?.verdict === "pass" && verdict === "fail";
	return {
		verdict,
		overridden,
		summary: String(raw?.summary ?? ""),
		criteria_results: results,
		unmet,
		missingCriteria,
		blockers,
		next_actions: nextActions,
	};
}

export function loadCampaign(dir) {
	const metaFile = join(dir, "MILESTONES.json");
	const briefFile = join(dir, "BRIEF.md");
	if (!existsSync(metaFile)) return null;
	const state = JSON.parse(readFileSync(metaFile, "utf8"));
	const brief = existsSync(briefFile) ? readFileSync(briefFile, "utf8") : "";
	return { dir, brief, state };
}

export function saveCampaign(dir, state, brief = null) {
	mkdirSync(dir, { recursive: true });
	if (typeof brief === "string") writeFileSync(join(dir, "BRIEF.md"), brief.trim() + "\n", "utf8");
	state.updated_at = new Date().toISOString();
	atomicJson(join(dir, "MILESTONES.json"), state);
}

export function appendCampaignLog(dir, line) {
	mkdirSync(dir, { recursive: true });
	appendFileSync(join(dir, "LOG.md"), `- [${new Date().toISOString()}] ${line}\n`, "utf8");
}

export function listCampaigns(cwd = process.cwd()) {
	const root = teamworkRoot(cwd);
	if (!existsSync(root)) return [];
	const out = [];
	for (const name of readdirSync(root).sort()) {
		const loaded = loadCampaign(join(root, name));
		if (loaded) out.push(loaded);
	}
	return out;
}

export function formatCampaignStatus(campaign) {
	if (!campaign) return "No active /teamwork campaign.";
	const { state, dir } = campaign;
	const done = state.milestones.filter((m) => m.status === "done").length;
	const lines = [
		`Teamwork: ${state.title} (${state.slug})  [${state.status}]  ${done}/${state.milestones.length} done`,
		`Folder: ${dir}`,
	];
	for (const m of state.milestones) {
		const mark = { done: "✓", in_progress: "●", auditing: "◎", blocked: "✗", pending: "○" }[m.status] ?? "○";
		const deps = m.depends_on?.length ? ` (after ${m.depends_on.join(",")})` : "";
		lines.push(`  ${mark} ${m.id}: ${m.title} [${m.strategy || "direct"}] (${m.status})${deps}`);
	}
	return lines.join("\n");
}

export function buildAuditorPrompt(campaign, milestone, submission) {
	return [
		`You are an INDEPENDENT MILESTONE AUDITOR in a fresh context.`,
		`You did NOT implement this milestone. Inspect the actual files and run verification commands directly.`,
		``,
		`Campaign BRIEF (${join(campaign.dir, "BRIEF.md")}):\n${campaign.brief}`,
		``,
		`Milestone ${milestone.id}: ${milestone.title}`,
		`Goal: ${milestone.goal}`,
		`Required acceptance criteria (evaluate EVERY SINGLE ONE in criteria_results):`,
		...milestone.criteria.map((c, i) => `${i + 1}. ${c}`),
		``,
		`Submitted summary:\n${submission.summary}`,
		submission.deliverables?.length ? `Deliverables: ${submission.deliverables.join(", ")}` : "",
		submission.evidence ? `Claimed evidence:\n${submission.evidence}` : "",
		``,
		`Audit rules:`,
		`1. Verify every criterion independently by reading files and running read-only/test commands.`,
		`2. Do NOT edit product files.`,
		`3. Return one entry in \`criteria_results\` for EVERY required criterion above (with concrete evidence).`,
		`4. Call \`finish\` with verdict="pass" ONLY if EVERY criterion is met and there are zero blockers.`,
	].filter(Boolean).join("\n");
}

const MilestoneInput = Type.Object({
	id: Type.String({ description: "Short ID, e.g. M1, M2" }),
	title: Type.String({ description: "Short milestone title" }),
	goal: Type.String({ description: "What this milestone delivers" }),
	depends_on: Type.Optional(Type.Array(Type.String(), { description: "IDs of prerequisite milestones" })),
	strategy: Type.Optional(StringEnum(["direct", "swarm", "workflow", "boost"])),
	criteria: Type.Array(Type.String(), { description: "Concrete checkable acceptance criteria for the Audit Gate" }),
});

const Params = Type.Object({
	action: StringEnum(["init_brief", "start_milestone", "submit_milestone", "status"], {
		description: "init_brief: save BRIEF.md + MILESTONES.json after scoping; start_milestone: begin a ready milestone; submit_milestone: trigger independent Audit Gate; status: view progress",
	}),
	slug: Type.Optional(Type.String({ description: "For init_brief: short folder name under .ferry/teamwork/" })),
	title: Type.Optional(Type.String({ description: "For init_brief: campaign title" })),
	brief: Type.Optional(Type.String({ description: "For init_brief: full Markdown content for BRIEF.md (goals, non-goals, constraints, verification contract)" })),
	milestones: Type.Optional(Type.Array(MilestoneInput, { description: "For init_brief: ordered DAG of milestones" })),
	milestone_id: Type.Optional(Type.String({ description: "For start_milestone / submit_milestone: milestone ID" })),
	summary: Type.Optional(Type.String({ description: "For submit_milestone: what was built and verified" })),
	deliverables: Type.Optional(Type.Array(Type.String(), { description: "For submit_milestone: file paths or outputs produced" })),
	evidence: Type.Optional(Type.String({ description: "For submit_milestone: test results or verification notes" })),
});

const tell = (ctx, text) => (ctx.hasUI ? ctx.ui.notify(text, "info") : process.stdout.write(`${text}\n`));

export function createTeamwork(cfg, deps = {}) {
	return (pi) => {
		let campaign = null; // { dir, brief, state }
		let settleNudges = 0;

		const setToolsActive = (on) => {
			try {
				const cur = pi.getActiveTools();
				const next = on ? [...new Set([...cur, ...TEAMWORK_TOOLS])] : cur.filter((t) => !TEAMWORK_TOOLS.includes(t));
				pi.setActiveTools(next);
			} catch {
				// ignore
			}
		};

		const draw = (ctx) => {
			if (!ctx?.hasUI) return;
			if (!campaign || !["scoping", "active"].includes(campaign.state.status)) {
				return ctx.ui.setWidget("ferry-teamwork", undefined);
			}
			const s = campaign.state;
			const done = s.milestones.filter((m) => m.status === "done").length;
			const cur = s.milestones.find((m) => m.id === s.active_milestone);
			const curText = cur ? ` | ${cur.id}: ${cur.title} (${cur.status})` : "";
			ctx.ui.setWidget("ferry-teamwork", [`Teamwork: ${s.title} [${done}/${s.milestones.length}]${curText}`]);
		};

		pi.registerTool({
			name: "teamwork_update",
			label: "Teamwork",
			description: "Manage a long-horizon /teamwork campaign: lock BRIEF.md & MILESTONES.json (`init_brief`), start ready milestones (`start_milestone`), submit deliverables to the independent Audit Gate (`submit_milestone`), or check `status`.",
			promptSnippet: "Manage /teamwork BRIEF, milestones, and independent Audit Gates",
			parameters: Params,
			async execute(_id, params, signal, _onUpdate, ctx) {
				const cwd = ctx?.cwd ?? process.cwd();
				if (params.action === "status") {
					return { content: [{ type: "text", text: formatCampaignStatus(campaign) }], details: { active: Boolean(campaign) } };
				}
				if (params.action === "init_brief") {
					if (!params.brief?.trim()) throw new Error("brief is required for init_brief.");
					validateMilestones(params.milestones);
					const title = String(params.title || params.slug || "Teamwork Campaign").trim();
					const slug = slugify(params.slug || title);
					const dir = join(teamworkRoot(cwd), slug);
					const milestones = params.milestones.map((m) => ({
						id: String(m.id).trim(),
						title: String(m.title).trim(),
						goal: String(m.goal ?? "").trim(),
						depends_on: [...(m.depends_on ?? [])],
						strategy: m.strategy || "direct",
						criteria: m.criteria.map((c) => String(c).trim()).filter(Boolean),
						status: "pending",
						audit_attempts: 0,
						audit_history: [],
					}));
					const first = nextReadyMilestone(milestones);
					if (first) first.status = "in_progress";
					const state = {
						slug,
						title,
						status: "active",
						created_at: new Date().toISOString(),
						updated_at: new Date().toISOString(),
						active_milestone: first?.id ?? null,
						milestones,
					};
					saveCampaign(dir, state, params.brief);
					appendCampaignLog(dir, `Initialized campaign "${title}" with ${milestones.length} milestone(s). Started ${first?.id ?? "none"}.`);
					campaign = { dir, brief: params.brief.trim(), state };
					settleNudges = 0;
					draw(ctx);
					return {
						content: [{
							type: "text",
							text: `Saved BRIEF.md and MILESTONES.json to ${dir}.\n\n${formatCampaignStatus(campaign)}\n\n` +
								(first ? `Begin ${first.id} ("${first.title}", strategy: ${first.strategy}). When ready, call teamwork_update(action="submit_milestone", milestone_id="${first.id}", ...).` : ""),
						}],
						details: { slug, dir, active_milestone: first?.id },
					};
				}
				if (!campaign) throw new Error("No active /teamwork campaign. Call init_brief first or run /teamwork resume.");
				const s = campaign.state;
				if (params.action === "start_milestone") {
					const m = s.milestones.find((x) => x.id === params.milestone_id);
					if (!m) throw new Error(`Unknown milestone "${params.milestone_id}".`);
					const done = new Set(s.milestones.filter((x) => x.status === "done").map((x) => x.id));
					const missing = (m.depends_on ?? []).filter((d) => !done.has(d));
					if (missing.length) throw new Error(`Cannot start ${m.id}: prerequisite milestone(s) not done yet: ${missing.join(", ")}`);
					m.status = "in_progress";
					s.active_milestone = m.id;
					s.status = "active";
					saveCampaign(campaign.dir, s);
					appendCampaignLog(campaign.dir, `Started milestone ${m.id}: ${m.title}.`);
					draw(ctx);
					return { content: [{ type: "text", text: `Started ${m.id}: ${m.title} (strategy: ${m.strategy}).` }], details: { milestone: m.id } };
				}
				if (params.action === "submit_milestone") {
					const mid = params.milestone_id || s.active_milestone;
					const m = s.milestones.find((x) => x.id === mid);
					if (!m) throw new Error(`Unknown milestone "${mid}".`);
					if (!params.summary?.trim()) throw new Error("summary is required for submit_milestone.");
					const runner = deps.runStructuredAgent ?? cfg.runStructuredAgent;
					if (!runner) throw new Error("Subagents are disabled; enable subagents to run the Teamwork Audit Gate.");
					m.status = "auditing";
					saveCampaign(campaign.dir, s);
					draw(ctx);

					const prompt = buildAuditorPrompt(campaign, m, params);
					const out = await runner({
						agent: "review",
						role: `Auditor (${m.id})`,
						description: `audit ${m.id}: ${m.title}`,
						prompt,
						schema: AUDIT_SCHEMA,
						thinkingLevel: "high",
						tools: ["bash", "read", "grep", "find", "ls", "office_read"],
						ctx,
						signal,
					});
					m.audit_attempts = (m.audit_attempts || 0) + 1;
					const audit = evaluateAudit(out.result, m);
					m.audit_history.push({ attempt: m.audit_attempts, at: new Date().toISOString(), ...audit });

					const reportLines = [
						`Audit Gate for ${m.id} (attempt ${m.audit_attempts}/${MAX_AUDIT_ATTEMPTS}): ${audit.verdict.toUpperCase()}${audit.overridden ? " (overridden by Audit Gate)" : ""}`,
						audit.summary ? `Summary: ${audit.summary}` : "",
						...audit.criteria_results.map((r) => `  [${r.met ? "MET" : "UNMET"}] ${r.criterion} — ${r.evidence}`),
						...(audit.blockers.length ? [`Blockers:\n  - ${audit.blockers.join("\n  - ")}`] : []),
						...(audit.next_actions.length ? [`Next actions:\n  - ${audit.next_actions.join("\n  - ")}`] : []),
					].filter(Boolean).join("\n");

					if (audit.verdict === "pass") {
						m.status = "done";
						appendCampaignLog(campaign.dir, `Milestone ${m.id} PASSED audit (attempt ${m.audit_attempts}).`);
						const next = nextReadyMilestone(s.milestones);
						if (next) {
							next.status = "in_progress";
							s.active_milestone = next.id;
							saveCampaign(campaign.dir, s);
							draw(ctx);
							cfg.phone?.(`Teamwork ${m.id} passed`, `Next: ${next.id} ${next.title}`, "goal");
							return {
								content: [{ type: "text", text: `${reportLines}\n\nMilestone ${m.id} unlocked next milestone ${next.id}: "${next.title}" (strategy: ${next.strategy}). Proceed with ${next.id}.` }],
								details: { verdict: "pass", milestone: m.id, next: next.id },
							};
						}
						s.active_milestone = null;
						s.status = "completed";
						saveCampaign(campaign.dir, s);
						appendCampaignLog(campaign.dir, `Campaign "${s.title}" COMPLETED.`);
						setToolsActive(false);
						draw(ctx);
						cfg.phone?.(`Teamwork completed: ${s.title}`, `All ${s.milestones.length} milestones passed audit.`, "goal");
						return {
							content: [{ type: "text", text: `${reportLines}\n\nAll ${s.milestones.length} milestones passed Audit Gate! Present the final campaign summary to the user.` }],
							details: { verdict: "pass", completed: true },
						};
					}

					appendCampaignLog(campaign.dir, `Milestone ${m.id} FAILED audit (attempt ${m.audit_attempts}): ${audit.blockers.join("; ") || audit.unmet.map((u) => u.criterion).join("; ")}`);
					if (m.audit_attempts >= MAX_AUDIT_ATTEMPTS) {
						m.status = "blocked";
						s.status = "blocked";
						saveCampaign(campaign.dir, s);
						setToolsActive(false);
						draw(ctx);
						cfg.phone?.(`Teamwork blocked on ${m.id}`, audit.summary.slice(0, 120), "goal");
						return {
							content: [{ type: "text", text: `${reportLines}\n\nAudit failed ${MAX_AUDIT_ATTEMPTS} times; campaign paused as blocked. Report the blockers to the user.` }],
							details: { verdict: "fail", blocked: true },
						};
					}
					m.status = "in_progress";
					saveCampaign(campaign.dir, s);
					settleNudges = 0;
					draw(ctx);
					return {
						content: [{ type: "text", text: `${reportLines}\n\nAddress every unmet criterion and blocker above, then call teamwork_update(action="submit_milestone", milestone_id="${m.id}", ...) again.` }],
						details: { verdict: "fail", attempt: m.audit_attempts },
					};
				}
				throw new Error(`Unknown teamwork_update action "${params.action}".`);
			},
		});

		pi.on("session_start", (_ev, ctx) => {
			setToolsActive(false);
			draw(ctx);
		});

		pi.on("agent_before_settle", (event, ctx) => {
			if (!campaign || campaign.state.status !== "active") return;
			if (event.outcome === "aborted" && !steerState.redirecting) {
				campaign.state.status = "paused";
				saveCampaign(campaign.dir, campaign.state);
				draw(ctx);
				return;
			}
			if (event.outcome !== "completed") return;
			const cur = campaign.state.milestones.find((m) => m.id === campaign.state.active_milestone);
			if (!cur || cur.status === "done") return;
			if (++settleNudges > 2) return;
			return {
				continue: true,
				message: {
					customType: "ferry-teamwork-nudge",
					display: false,
					content: `Teamwork campaign "${campaign.state.title}" is active on milestone ${cur.id} ("${cur.title}"). Continue executing it and call \`teamwork_update(action="submit_milestone", milestone_id="${cur.id}", ...)\` when ready for the Audit Gate (or run /teamwork pause).`,
				},
			};
		});

		pi.registerCommand("teamwork", {
			description: "Long-horizon milestone-governed campaign (/teamwork <objective> | status | list | resume [slug] | pause | stop)",
			handler: async (raw, ctx) => {
				const cwd = ctx?.cwd ?? process.cwd();
				const text = String(raw ?? "").trim();
				if (!text || /^status$/i.test(text)) {
					return tell(ctx, formatCampaignStatus(campaign));
				}
				if (/^list$/i.test(text)) {
					const all = listCampaigns(cwd);
					if (!all.length) return tell(ctx, `No saved campaigns in ${teamworkRoot(cwd)}. Start one with: /teamwork <objective>`);
					return tell(ctx, all.map((c) => `  ${c.state.slug.padEnd(24)} [${c.state.status}]  ${c.state.title}`).join("\n"));
				}
				if (/^(pause|stop)$/i.test(text)) {
					if (!campaign) return tell(ctx, "No active /teamwork campaign.");
					campaign.state.status = "paused";
					saveCampaign(campaign.dir, campaign.state);
					setToolsActive(false);
					draw(ctx);
					return tell(ctx, `Paused campaign "${campaign.state.slug}". Resume anytime with: /teamwork resume ${campaign.state.slug}`);
				}
				if (/^resume(?:\s+(.+))?$/i.test(text)) {
					const want = /^resume(?:\s+(.+))?$/i.exec(text)[1]?.trim();
					const all = listCampaigns(cwd);
					const picked = want ? all.find((c) => c.state.slug === want) : all.find((c) => c.state.status !== "completed") ?? all[all.length - 1];
					if (!picked) return tell(ctx, want ? `Campaign "${want}" not found.` : "No saved campaigns to resume.");
					picked.state.status = "active";
					if (!picked.state.active_milestone) {
						const next = nextReadyMilestone(picked.state.milestones);
						if (next) {
							next.status = "in_progress";
							picked.state.active_milestone = next.id;
						}
					}
					saveCampaign(picked.dir, picked.state);
					campaign = picked;
					settleNudges = 0;
					setToolsActive(true);
					draw(ctx);
					pi.sendUserMessage(
						`Resume /teamwork campaign "${picked.state.title}" (${picked.dir}).\n\n` +
						`BRIEF.md:\n${picked.brief}\n\n${formatCampaignStatus(picked)}\n\n` +
						`Continue from active milestone ${picked.state.active_milestone} and submit via \`teamwork_update(action="submit_milestone", ...)\` when ready for the Audit Gate.`,
					);
					return;
				}
				// Start a fresh campaign (Phase 1 scoping interview first!)
				setToolsActive(true);
				pi.sendUserMessage(
					`Start a /teamwork milestone-governed campaign for this objective. First read ${TEAMWORK_SKILL}, ` +
					`inspect the repository, run a focused scoping interview with \`ask_user\` to lock requirements, non-goals, and milestones, ` +
					`then call \`teamwork_update(action="init_brief", ...)\` to persist BRIEF.md & MILESTONES.json and execute milestone-by-milestone through Audit Gates.\n\nObjective:\n${text}`,
				);
			},
		});
	};
}

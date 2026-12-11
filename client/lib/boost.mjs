// Depth-first adversarial reasoning & falsification loop (`/boost`).
//
// Designed for one hard, stubborn problem (tricky bug, race condition, complex algorithm,
// subtle spec/standard claim) where a single pass settles too early:
// 1. Frame: isolate the problem, state a falsifiable hypothesis and concrete checks.
// 2. Build: produce a candidate fix/argument and run local checks.
// 3. Falsify: spawn a fresh-context independent Adversarial Falsifier (thinking="high")
//    whose sole job is to break the candidate and verify the regression ratchet, returning
//    strict schema-validated JSON (`verdict`, `checks_run`, `counterexamples`).
// 4. Ratchet: fail overrides pass if any baseline check fails or any critical/high
//    counterexample exists; loop until the falsifier cannot break it or maxRounds is reached.
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { steerState } from "./steer.mjs";

const BOOST_SKILL = fileURLToPath(new URL("../skills/boost/SKILL.md", import.meta.url));
const ENTRY = "ferry-boost";
export const BOOST_TOOLS = ["boost_falsify"];
const DEFAULT_MAX_ROUNDS = 4;

export const FALSIFIER_SCHEMA = {
	type: "object",
	required: ["verdict", "summary", "checks_run", "counterexamples"],
	properties: {
		verdict: { enum: ["pass", "fail"] },
		summary: { type: "string" },
		checks_run: {
			type: "array",
			items: {
				type: "object",
				required: ["check", "passed", "detail"],
				properties: {
					check: { type: "string" },
					passed: { type: "boolean" },
					detail: { type: "string" },
				},
			},
		},
		counterexamples: {
			type: "array",
			items: {
				type: "object",
				required: ["title", "severity", "reproduction", "expected", "actual"],
				properties: {
					title: { type: "string" },
					severity: { enum: ["critical", "high", "medium", "low"] },
					reproduction: { type: "string" },
					expected: { type: "string" },
					actual: { type: "string" },
					citation: { type: "string" },
				},
			},
		},
	},
};

/**
 * Deterministic regression ratchet: never allow `pass` if any check failed or any
 * critical/high counterexample was found.
 */
export function evaluateFalsification(raw) {
	const checks = Array.isArray(raw?.checks_run) ? raw.checks_run : [];
	const counterexamples = Array.isArray(raw?.counterexamples) ? raw.counterexamples : [];
	const failedChecks = checks.filter((c) => !c.passed);
	const blocking = counterexamples.filter((c) => c.severity === "critical" || c.severity === "high");
	const verdict = (raw?.verdict === "pass" && failedChecks.length === 0 && blocking.length === 0) ? "pass" : "fail";
	const overridden = raw?.verdict === "pass" && verdict === "fail";
	return {
		verdict,
		overridden,
		summary: String(raw?.summary ?? ""),
		checks_run: checks,
		counterexamples,
		failedChecks,
		blocking,
	};
}

export function buildFalsifierPrompt(state, submission) {
	const prior = state.history.length
		? `\nPrevious falsification rounds (${state.history.length}):\n` +
			state.history.map((h) => `- Round ${h.round} (${h.verdict}): ${h.summary}${h.counterexamples.length ? ` [${h.counterexamples.map((c) => c.title).join("; ")}]` : ""}`).join("\n")
		: "";
	const checksList = state.checks.length
		? state.checks.map((c, i) => `${i + 1}. ${c}`).join("\n")
		: "(No baseline checks declared; construct your own adversarial tests and boundary checks.)";
	const filesList = submission.changed_files?.length
		? submission.changed_files.join(", ")
		: "(none specified — inspect git status/diff or cited artifacts directly)";
	return [
		`You are an INDEPENDENT ADVERSARIAL FALSIFIER attacking a candidate solution in a fresh context.`,
		`You did NOT write this solution. Your job is to TRY TO BREAK IT, not to praise it.`,
		``,
		`Problem statement:\n${state.problem}`,
		state.hypothesis ? `\nBuilder's hypothesis:\n${state.hypothesis}` : "",
		`\nBaseline checks / regression ratchet (EVERY one must still pass):\n${checksList}`,
		`\nCandidate summary (Round ${state.round + 1}/${state.maxRounds}):\n${submission.candidate_summary}`,
		`\nChanged or target files: ${filesList}`,
		submission.evidence ? `\nBuilder's claimed evidence:\n${submission.evidence}` : "",
		prior,
		``,
		`Attack instructions:`,
		`1. Read the actual changed files / deliverables directly (never trust the builder's summary alone).`,
		`2. Re-run every baseline check command (using bash) to verify zero regressions.`,
		`3. Actively try to break the solution: test edge cases, boundary values, race conditions, error paths, Windows/UTF-8 issues, or contradicting spec clauses.`,
		`4. Do NOT edit product files (clean up any temporary probe scripts you run).`,
		`5. Call \`finish\` with the exact JSON schema: verdict="pass" ONLY if every check passed and you found no critical/high counterexample; otherwise verdict="fail" with concrete reproducible counterexamples.`,
	].filter(Boolean).join("\n");
}

export function formatFalsification(evalRes, round, maxRounds) {
	const lines = [
		`Falsifier verdict (Round ${round}/${maxRounds}): ${evalRes.verdict.toUpperCase()}${evalRes.overridden ? " (overridden by regression ratchet)" : ""}`,
		evalRes.summary ? `Summary: ${evalRes.summary}` : "",
	];
	if (evalRes.checks_run.length) {
		lines.push("Checks:");
		for (const c of evalRes.checks_run) {
			lines.push(`  [${c.passed ? "PASS" : "FAIL"}] ${c.check}${c.detail ? ` — ${c.detail}` : ""}`);
		}
	}
	if (evalRes.counterexamples.length) {
		lines.push("Counterexamples:");
		for (const cx of evalRes.counterexamples) {
			lines.push(`  - [${cx.severity.toUpperCase()}] ${cx.title}: expected ${cx.expected}, got ${cx.actual}`);
			if (cx.reproduction) lines.push(`    Repro: ${cx.reproduction}`);
			if (cx.citation) lines.push(`    Where: ${cx.citation}`);
		}
	}
	return lines.filter(Boolean).join("\n");
}

function lastBoostEntry(ctx) {
	const entries = ctx?.sessionManager?.getBranch?.() ?? [];
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "custom" && entries[i].customType === ENTRY) return entries[i].data ?? null;
	}
	return null;
}

const tell = (ctx, text) => (ctx.hasUI ? ctx.ui.notify(text, "info") : process.stdout.write(`${text}\n`));

const Params = Type.Object({
	action: StringEnum(["frame", "submit", "status"], {
		description: "frame: lock hypothesis and baseline checks; submit: send candidate to independent adversarial falsifier; status: inspect boost state",
	}),
	hypothesis: Type.Optional(Type.String({ description: "For frame: explicit falsifiable hypothesis about root cause or approach" })),
	checks: Type.Optional(Type.Array(Type.String(), { description: "For frame: concrete verification commands or objective checks for the regression ratchet" })),
	candidate_summary: Type.Optional(Type.String({ description: "For submit: concise summary of the candidate fix or technical conclusion" })),
	changed_files: Type.Optional(Type.Array(Type.String(), { description: "For submit: files modified or deliverable paths to inspect" })),
	evidence: Type.Optional(Type.String({ description: "For submit: concrete test output or citations observed locally" })),
});

export function createBoost(cfg, deps = {}) {
	return (pi) => {
		let state = null;
		let settleNudges = 0;

		const setToolsActive = (on) => {
			try {
				const cur = pi.getActiveTools();
				const next = on ? [...new Set([...cur, ...BOOST_TOOLS])] : cur.filter((t) => !BOOST_TOOLS.includes(t));
				pi.setActiveTools(next);
			} catch {
				// ignore when runtime does not expose active tools
			}
		};

		const persist = () => {
			try {
				if (state) pi.appendEntry(ENTRY, state);
			} catch {
				// ignore in headless tests without session manager
			}
		};

		const draw = (ctx) => {
			if (!ctx?.hasUI) return;
			if (!state?.active) return ctx.ui.setWidget("ferry-boost", undefined);
			const shortProb = state.problem.replace(/\s+/g, " ").slice(0, 60);
			ctx.ui.setWidget("ferry-boost", [
				`Boost [${state.phase}] round ${state.round}/${state.maxRounds}: ${shortProb}`,
			]);
		};

		const restoreThinking = () => {
			if (state?.savedThinking && pi.setThinkingLevel) {
				try { pi.setThinkingLevel(state.savedThinking); } catch {}
				state.savedThinking = null;
			}
		};

		const stopBoost = (ctx, phase = "stopped") => {
			if (!state) return;
			state.active = false;
			state.phase = phase;
			restoreThinking();
			persist();
			setToolsActive(false);
			draw(ctx);
		};

		const startBoost = (problem, ctx) => {
			const prevThinking = pi.getThinkingLevel?.() ?? null;
			if (pi.setThinkingLevel && prevThinking !== "high" && prevThinking !== "xhigh") {
				try { pi.setThinkingLevel("high"); } catch {}
			}
			state = {
				active: true,
				problem: String(problem ?? "").trim(),
				phase: "frame",
				round: 0,
				maxRounds: Math.max(1, Number(cfg.boostMaxRounds) || DEFAULT_MAX_ROUNDS),
				hypothesis: "",
				checks: [],
				history: [],
				savedThinking: prevThinking,
			};
			settleNudges = 0;
			persist();
			setToolsActive(true);
			draw(ctx);
			return state;
		};

		cfg.boostControl = {
			start: (problem, ctx) => startBoost(problem, ctx),
			stop: (ctx) => stopBoost(ctx, "stopped"),
			state: () => state,
		};

		pi.registerTool({
			name: "boost_falsify",
			label: "Boost Falsifier",
			description: "Depth-first adversarial verification loop for /boost. First call action='frame' with your hypothesis and baseline checks, then call action='submit' to attack your candidate with a fresh-context independent falsifier.",
			promptSnippet: "Frame hypotheses and attack candidate solutions with an independent adversarial falsifier",
			parameters: Params,
			async execute(_id, params, signal, _onUpdate, ctx) {
				if (!state) {
					if (params.action === "status") return { content: [{ type: "text", text: "No active /boost session." }], details: {} };
					startBoost(params.hypothesis || params.candidate_summary || "boost task", ctx);
				}
				if (params.action === "status") {
					const text = `Boost [${state.phase}] round ${state.round}/${state.maxRounds}\nProblem: ${state.problem}\nHypothesis: ${state.hypothesis || "(none)"}\nChecks: ${state.checks.join("; ") || "(none)"}`;
					return { content: [{ type: "text", text }], details: { state } };
				}
				if (params.action === "frame") {
					state.hypothesis = String(params.hypothesis ?? "").trim();
					state.checks = (params.checks ?? []).map((c) => String(c).trim()).filter(Boolean);
					state.phase = "build";
					persist();
					draw(ctx);
					return {
						content: [{ type: "text", text: `Boost framed (${state.checks.length} baseline check(s) locked for regression ratchet). Implement and verify your candidate, then call boost_falsify(action="submit").` }],
						details: { phase: state.phase, checks: state.checks.length },
					};
				}
				if (params.action === "submit") {
					if (!params.candidate_summary?.trim()) throw new Error("candidate_summary is required for submit.");
					const runner = deps.runStructuredAgent ?? cfg.runStructuredAgent;
					if (!runner) throw new Error("Subagents are disabled; enable subagents to run the independent /boost falsifier.");
					state.phase = "falsify";
					draw(ctx);
					const prompt = buildFalsifierPrompt(state, params);
					const out = await runner({
						agent: "review",
						role: "Adversarial Falsifier",
						description: `falsify round ${state.round + 1}`,
						prompt,
						schema: FALSIFIER_SCHEMA,
						thinkingLevel: "high",
						tools: ["bash", "read", "grep", "find", "ls", "office_read"],
						ctx,
						signal,
						disableBudgetGuard: false,
					});
					state.round++;
					const evalRes = evaluateFalsification(out.result);
					state.history.push({
						round: state.round,
						verdict: evalRes.verdict,
						summary: evalRes.summary,
						checks_run: evalRes.checks_run,
						counterexamples: evalRes.counterexamples,
					});
					const report = formatFalsification(evalRes, state.round, state.maxRounds);
					if (evalRes.verdict === "pass") {
						stopBoost(ctx, "verified");
						return {
							content: [{ type: "text", text: `${report}\n\nBoost verified! Present the final solution and verification evidence concisely to the user.` }],
							details: { verdict: "pass", round: state.round },
						};
					}
					if (state.round >= state.maxRounds) {
						stopBoost(ctx, "stopped");
						cfg.phone?.("Boost reached max rounds", `${state.problem.slice(0, 80)} (${evalRes.counterexamples.length} open counterexample(s))`, "goal");
						return {
							content: [{ type: "text", text: `${report}\n\nReached boost maxRounds (${state.maxRounds}). Report the remaining counterexamples and options honestly to the user.` }],
							details: { verdict: "fail", exhausted: true, round: state.round },
						};
					}
					state.phase = "build";
					settleNudges = 0;
					persist();
					draw(ctx);
					return {
						content: [{ type: "text", text: `${report}\n\nFix every counterexample above WITHOUT breaking any previously passing check, then call boost_falsify(action="submit") again.` }],
						details: { verdict: "fail", round: state.round, counterexamples: evalRes.counterexamples.length },
					};
				}
				throw new Error(`Unknown boost_falsify action "${params.action}".`);
			},
		});

		pi.on("session_start", (_ev, ctx) => {
			const prev = lastBoostEntry(ctx);
			state = prev?.active ? { ...prev, active: false, phase: "paused" } : prev;
			setToolsActive(Boolean(state?.active));
			draw(ctx);
		});

		pi.on("agent_before_settle", (event, ctx) => {
			if (!state?.active) return;
			if (event.outcome === "aborted" && !steerState.redirecting) {
				stopBoost(ctx, "stopped");
				return;
			}
			if (event.outcome !== "completed") return;
			if (++settleNudges > 2) return;
			const msg = state.phase === "frame"
				? "Boost is active (phase: frame). Call `boost_falsify(action='frame', hypothesis=..., checks=[...])` first, then build and submit for independent falsification."
				: `Boost is active (round ${state.round}/${state.maxRounds}, not yet verified). Call \`boost_falsify(action='submit', ...)\` to attack your candidate with the independent falsifier before concluding.`;
			return {
				continue: true,
				message: { customType: "ferry-boost-nudge", display: false, content: msg },
			};
		});

		pi.on("session_shutdown", (_ev, ctx) => {
			if (state?.active) restoreThinking();
			draw(ctx);
		});

		pi.registerCommand("boost", {
			description: "Deep adversarial reasoning & falsification loop for one hard problem (/boost <problem> | status | stop)",
			handler: async (raw, ctx) => {
				const text = String(raw ?? "").trim();
				if (!text || /^status$/i.test(text)) {
					if (!state) return tell(ctx, "No active /boost session. Start one with: /boost <hard bug or technical problem>");
					return tell(ctx, `Boost [${state.phase}] round ${state.round}/${state.maxRounds}\nProblem: ${state.problem}\nHypothesis: ${state.hypothesis || "(none)"}\nChecks: ${state.checks.join("; ") || "(none)"}`);
				}
				if (/^stop$/i.test(text)) {
					if (!state?.active) return tell(ctx, "No active /boost session.");
					stopBoost(ctx, "stopped");
					return tell(ctx, "Boost stopped.");
				}
				startBoost(text, ctx);
				pi.sendUserMessage(
					`Start a /boost deep reasoning & adversarial falsification loop for this problem. First read ${BOOST_SKILL}, ` +
					`isolate the root cause/assumptions, call \`boost_falsify(action="frame", ...)\` with a falsifiable hypothesis and concrete checks, ` +
					`build & verify the candidate, then submit it via \`boost_falsify(action="submit", ...)\` until the independent falsifier cannot break it.\n\nProblem:\n${text}`,
				);
			},
		});
	};
}

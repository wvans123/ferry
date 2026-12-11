// Programmatic deterministic workflows (`run_workflow` tool + `/run-workflow` command).
//
// Runs a Python 3.8+ script with top-level `await` that orchestrates isolated Ferry agents
// via a localhost-only JSON-RPC bridge. Agents must return strict JSON matching `schema`
// through the `finish` tool so messy intermediate reads stay out of the main conversation.
// Reusable scripts can be saved in `<project>/.ferry/workflows/*.py` or `<FERRY_HOME>/workflows/*.py`.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { cleanOldFiles, FERRY_HOME } from "./config.mjs";
import { projectRoot } from "./resources.mjs";
import { findPython } from "./setup.mjs";
import { createFinishExtension, createGitWorktree, createTranscript, discoverAgents, removeGitWorktree, transcriptPath, withSlot } from "./subagent.mjs";
import { trackSubagent } from "./jobs.mjs";
import { promptWithRecovery } from "./upload.mjs";

const RUNNER_PY = fileURLToPath(new URL("./workflow_runner.py", import.meta.url));
const WORKFLOW_SKILL = fileURLToPath(new URL("../skills/workflow/SKILL.md", import.meta.url));
export const WORKFLOWS_DIR = join(FERRY_HOME, "workflows");
const MAX_OUTPUT_CHARS = 30_000;

/** Discover saved `.py` workflows in user and project folders (project wins on name collision). */
export function discoverWorkflows(cwd = process.cwd()) {
	const byName = new Map();
	const roots = [...new Set([projectRoot(cwd), cwd].filter(Boolean))];
	const dirs = [
		{ dir: WORKFLOWS_DIR, scope: "user" },
		...roots.map((r) => ({ dir: join(r, ".ferry", "workflows"), scope: "project" })),
	];
	for (const { dir, scope } of dirs) {
		if (!existsSync(dir)) continue;
		for (const f of readdirSync(dir).filter((n) => n.endsWith(".py")).sort()) {
			const name = f.slice(0, -3);
			const file = join(dir, f);
			let description = "";
			try {
				const head = readFileSync(file, "utf8").slice(0, 1000);
				const doc = /^(?:\s*#.*\r?\n)*\s*(?:"""|''')([\s\S]*?)(?:"""|''')/.exec(head);
				const comment = /^\s*#\s*(.+)/.exec(head);
				description = (doc?.[1] ?? comment?.[1] ?? "").trim().split(/\r?\n/)[0].slice(0, 120);
			} catch {
				// skip unreadable
			}
			byName.set(name, { name, file, scope, description });
		}
	}
	return [...byName.values()];
}

function readJsonBody(req) {
	return new Promise((resolveBody, rejectBody) => {
		const chunks = [];
		let total = 0;
		req.on("data", (c) => {
			total += c.length;
			if (total > 16 * 1024 * 1024) return rejectBody(new Error("RPC body too large"));
			chunks.push(c);
		});
		req.on("end", () => {
			try {
				resolveBody(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
			} catch (e) {
				rejectBody(e);
			}
		});
		req.on("error", rejectBody);
	});
}

function defaultAgentHandlers(cfg, ctx, baseCwd, signal) {
	const stateful = new Map(); // handle_id -> { session, finishExt, worktree, standingSent, label, agent, transcript }
	const limit = Math.max(1, Number(cfg.maxParallel) || 3);

	async function runOnce(spec) {
		if (!cfg.runStructuredAgent) throw new Error("Subagents are disabled; enable subagents to run workflow agents.");
		let wt = null;
		let runCwd = baseCwd;
		if (spec.workspace === "share" || spec.workspace === "branch") {
			wt = createGitWorktree(baseCwd, spec.role || spec.type_name || "wf");
			runCwd = wt.dir;
		}
		try {
			const out = await cfg.runStructuredAgent({
				agent: spec.type_name || "general",
				prompt: spec.prompt,
				schema: spec.schema,
				description: spec.role || String(spec.prompt || "workflow step").split(/\r?\n/)[0].slice(0, 50),
				role: spec.role,
				model: spec.model || undefined,
				thinkingLevel: spec.thinking || undefined,
				tools: spec.tools || undefined,
				cwd: runCwd,
				ctx,
				signal,
			});
			return { result: out.result, conversation_id: spec.handle_id };
		} finally {
			if (wt) removeGitWorktree(wt.repoRoot, wt.dir);
		}
	}

	async function runTurn(spec) {
		if (!cfg.openAgentSession) throw new Error("Subagents are disabled; enable subagents to run workflow agents.");
		let entry = stateful.get(spec.handle_id);
		if (!entry) {
			let wt = null;
			let runCwd = baseCwd;
			if (spec.workspace === "share" || spec.workspace === "branch") {
				wt = createGitWorktree(baseCwd, spec.role || spec.type_name || "wf");
				runCwd = wt.dir;
			}
			const finishExt = createFinishExtension(spec.schema);
			const role = spec.role || spec.type_name || "agent";
			const label = `wf:${role}`;
			const session = await cfg.openAgentSession({
				agent: spec.type_name || "general",
				label,
				ctx,
				cwd: runCwd,
				extraExtensions: [{ name: "ferry-finish", factory: finishExt.factory }],
				extraTools: ["finish", ...(spec.tools ?? [])],
				modelOverride: spec.model || undefined,
				thinkingLevel: spec.thinking || undefined,
				rolePrompt: spec.standing_prompt || undefined,
				disableBudgetGuard: true,
			});
			const transcript = createTranscript(transcriptPath(`wf-${spec.handle_id}`, role, role), `Workflow agent ${role}`);
			const found = discoverAgents(runCwd).find((a) => a.name === (spec.type_name || "general")) ?? { name: spec.type_name || "general" };
			entry = { session, finishExt, worktree: wt, standingSent: false, label, agent: found, transcript };
			stateful.set(spec.handle_id, entry);
		}
		entry.finishExt.reset(spec.schema);
		const prompt = (!entry.standingSent && spec.standing_prompt)
			? `${spec.standing_prompt}\n\n${spec.prompt}`
			: spec.prompt;
		entry.standingSent = true;
		entry.transcript?.task(prompt);
		return withSlot(limit, async () => {
			const stop = () => entry.session.abort().catch(() => {});
			signal?.addEventListener("abort", stop, { once: true });
			try {
				const left = await promptWithRecovery(entry.session, prompt, { aborted: () => signal?.aborted });
				if (signal?.aborted) throw new Error("Workflow aborted");
				if (left) throw new Error(`Workflow agent failed: ${left}`);
				if (!entry.finishExt.state.done) {
					const left2 = await promptWithRecovery(
						entry.session,
						"You ended without calling the `finish` tool. Call `finish` now with a JSON `result` strictly matching the required schema.",
						{ aborted: () => signal?.aborted },
					);
					if (left2) throw new Error(`Workflow agent failed: ${left2}`);
				}
				if (!entry.finishExt.state.done) {
					throw new Error(`Workflow agent "${entry.label}" ended without calling finish()`);
				}
				entry.transcript?.report(JSON.stringify(entry.finishExt.state.value));
				return { result: entry.finishExt.state.value, conversation_id: spec.handle_id };
			} finally {
				signal?.removeEventListener("abort", stop);
			}
		});
	}

	function closeHandle(handleId) {
		const entry = stateful.get(handleId);
		if (!entry) return;
		stateful.delete(handleId);
		try {
			entry.session.dispose();
		} catch {
			// best effort
		}
		if (entry.worktree) removeGitWorktree(entry.worktree.repoRoot, entry.worktree.dir);
	}

	function disposeAll() {
		for (const id of [...stateful.keys()]) closeHandle(id);
	}

	return { runOnce, runTurn, closeHandle, disposeAll };
}

/**
 * Execute a workflow Python script with a localhost JSON-RPC bridge.
 * `deps` allows injecting `runOnce`/`runTurn`/`closeHandle`/`python` in unit tests.
 */
export async function runWorkflow({
	cfg = {},
	ctx,
	script,
	scriptPath,
	description = "workflow",
	args = {},
	cwd,
	signal,
	onProgress,
	deps = {},
}) {
	if (Boolean(script) === Boolean(scriptPath)) {
		throw new Error("Provide exactly one of `script` or `script_path`.");
	}
	const runCwd = cwd ? resolve(ctx?.cwd ?? process.cwd(), cwd) : (ctx?.cwd ?? process.cwd());
	let resolvedScript = "";
	if (scriptPath) {
		const saved = discoverWorkflows(runCwd).find((w) => w.name === scriptPath);
		resolvedScript = saved ? saved.file : (isAbsolute(scriptPath) ? scriptPath : resolve(runCwd, scriptPath));
		if (!existsSync(resolvedScript)) throw new Error(`Workflow script not found: ${resolvedScript}`);
	}
	const py = deps.python ?? findPython(cfg, false);
	if (!py) throw new Error("Python 3.11+ is required to run workflow scripts, but was not found on PATH.");

	const token = randomBytes(24).toString("hex");
	const logs = [];
	let currentPhase = "";
	const handlers = deps.handlers ?? defaultAgentHandlers(cfg, ctx, runCwd, signal);

	const server = createServer(async (req, res) => {
		const send = (status, obj) => {
			const buf = Buffer.from(JSON.stringify(obj), "utf8");
			res.writeHead(status, { "Content-Type": "application/json", "Content-Length": buf.length });
			res.end(buf);
		};
		if (req.headers["x-ferry-wf-token"] !== token) return send(403, { error: "forbidden" });
		try {
			const body = await readJsonBody(req);
			if (req.url === "/rpc/log") {
				const line = String(body.text ?? "");
				logs.push(line);
				onProgress?.({ phase: currentPhase, logs: [...logs] });
				return send(200, { ok: true });
			}
			if (req.url === "/rpc/phase") {
				currentPhase = String(body.name ?? "");
				logs.push(`=== Phase: ${currentPhase} ===`);
				onProgress?.({ phase: currentPhase, logs: [...logs] });
				return send(200, { ok: true });
			}
			if (req.url === "/rpc/agent_run") {
				const out = await handlers.runOnce(body);
				return send(200, out);
			}
			if (req.url === "/rpc/agent_turn") {
				const out = await handlers.runTurn(body);
				return send(200, out);
			}
			if (req.url === "/rpc/agent_close") {
				handlers.closeHandle?.(body.handle_id);
				return send(200, { ok: true });
			}
			return send(404, { error: `unknown rpc path: ${req.url}` });
		} catch (e) {
			return send(500, { error: String(e?.message ?? e) });
		}
	});

	await new Promise((ok, bad) => {
		server.once("error", bad);
		server.listen(0, "127.0.0.1", () => ok());
	});
	const { port } = server.address();
	const url = `http://127.0.0.1:${port}`;

	// Save inline script to a temp file under <FERRY_HOME>/workflows/.runs/ so tracebacks show clean lines
	let tempFile = "";
	if (script) {
		const runsDir = join(WORKFLOWS_DIR, ".runs");
		mkdirSync(runsDir, { recursive: true });
		tempFile = join(runsDir, `wf-${Date.now()}-${randomBytes(3).toString("hex")}.py`);
		writeFileSync(tempFile, script, "utf8");
	}

	const env = {
		...process.env,
		PYTHONIOENCODING: "utf-8",
		PYTHONUTF8: "1",
		NO_PROXY: [process.env.NO_PROXY, "127.0.0.1", "localhost"].filter(Boolean).join(","),
		FERRY_WF_URL: url,
		FERRY_WF_TOKEN: token,
		FERRY_WF_CWD: runCwd,
		FERRY_WF_ARGS: JSON.stringify(args ?? {}),
		FERRY_WF_SCRIPT: resolvedScript || tempFile,
	};

	const stdoutChunks = [];
	const stderrChunks = [];
	const child = spawn(py[0], [...py.slice(1), "-u", RUNNER_PY], {
		cwd: runCwd,
		env,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	child.stdout.on("data", (d) => stdoutChunks.push(d));
	child.stderr.on("data", (d) => stderrChunks.push(d));

	const killChild = () => {
		try {
			child.kill("SIGTERM");
		} catch {
			// ignore
		}
	};
	signal?.addEventListener("abort", killChild, { once: true });

	try {
		const exitCode = await new Promise((resolveCode, rejectCode) => {
			child.once("error", rejectCode);
			child.once("close", (code) => resolveCode(code ?? 1));
		});
		const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
		const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
		const output = [stdout, stderr && exitCode === 0 ? stderr : ""].filter(Boolean).join("\n");
		if (signal?.aborted) throw new Error(`Workflow "${description}" was aborted.`);
		if (exitCode !== 0) {
			const msg = [
				`Workflow "${description}" failed (exit ${exitCode}).`,
				logs.length ? `Logs:\n${logs.join("\n")}` : "",
				stdout ? `Output:\n${stdout}` : "",
				stderr ? `Error:\n${stderr}` : "",
			].filter(Boolean).join("\n\n");
			throw new Error(msg.slice(0, MAX_OUTPUT_CHARS));
		}
		return { logs, output, phase: currentPhase, scriptFile: resolvedScript || tempFile };
	} finally {
		signal?.removeEventListener("abort", killChild);
		handlers.disposeAll?.();
		await new Promise((ok) => server.close(() => ok()));
	}
}

const Params = Type.Object({
	description: Type.String({ description: "Short one-line goal of the workflow (shown in UI)" }),
	script: Type.Optional(Type.String({ description: "Inline Python workflow source (supports top-level await with agent, parallel, pipeline, phase, log, args)" })),
	script_path: Type.Optional(Type.String({ description: "Path to a .py workflow script, or the name of a saved workflow in .ferry/workflows/ or ~/.ferry/workflows/" })),
	args: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "JSON object passed to the script as the `args` dict" })),
	cwd: Type.Optional(Type.String({ description: "Optional working directory (defaults to current project folder)" })),
});

const tell = (ctx, text) => (ctx.hasUI ? ctx.ui.notify(text, "info") : process.stdout.write(`${text}\n`));

export function createWorkflow(cfg) {
	return (pi) => {
		cleanOldFiles(join(WORKFLOWS_DIR, ".runs"));
		pi.registerTool({
			name: "run_workflow",
			label: "Workflow",
			description: "Run a Python workflow script that orchestrates multiple isolated agents with `agent(prompt, schema=...)`, " +
				"`parallel(items, fn)`, `pipeline(items, fn)`, `phase(name)`, and `log(...)`. Use when a task splits into staged " +
				"or repetitive multi-agent work (fan-out over files/documents/bugs -> structured JSON extraction -> conditional " +
				"loops/cross-check -> aggregate). Read the `workflow` skill before writing complex scripts.",
			promptSnippet: "Run a Python workflow script orchestrating parallel/staged agents with strict JSON schema outputs",
			parameters: Params,
			async execute(_id, params, signal, onUpdate, ctx) {
				const t = trackSubagent(`workflow: ${params.description}`);
				const stop = () => t.job.controller.abort();
				signal?.addEventListener("abort", stop, { once: true });
				try {
					const res = await runWorkflow({
						cfg,
						ctx,
						script: params.script,
						scriptPath: params.script_path,
						description: params.description,
						args: params.args ?? {},
						cwd: params.cwd,
						signal: t.job.controller.signal,
						onProgress: ({ phase, logs }) => {
							onUpdate?.({
								content: [{ type: "text", text: `Workflow: ${params.description}${phase ? ` [${phase}]` : ""}\n${logs.slice(-8).join("\n")}` }],
								details: { phase, logCount: logs.length },
							});
						},
					});
					const parts = [];
					if (res.logs.length) parts.push(`Logs:\n${res.logs.join("\n")}`);
					if (res.output) parts.push(`Output:\n${res.output}`);
					const text = (parts.join("\n\n") || "(workflow finished with no output)").slice(0, MAX_OUTPUT_CHARS);
					t.end(text.slice(0, 500));
					return { content: [{ type: "text", text }], details: { logs: res.logs.length, scriptFile: res.scriptFile } };
				} catch (e) {
					t.end(undefined, String(e?.message ?? e));
					throw e;
				} finally {
					signal?.removeEventListener("abort", stop);
				}
			},
		});

		pi.registerCommand("run-workflow", {
			description: "Run a saved workflow (/run-workflow <name> [--args '{...}']), list saved ones (/run-workflow list), or describe a multi-step workflow to build and run",
			handler: async (raw, ctx) => {
				const text = String(raw ?? "").trim();
				const cwd = ctx?.cwd ?? process.cwd();
				const saved = discoverWorkflows(cwd);
				if (!text || /^list$/i.test(text)) {
					if (!saved.length) {
						return tell(ctx, `No saved workflows yet.\nSave reusable scripts to ${join(cwd, ".ferry", "workflows")} or ${WORKFLOWS_DIR},\nor run: /run-workflow <describe the multi-step workflow you want>`);
					}
					const lines = saved.map((w) => `  ${w.name.padEnd(20)} [${w.scope === "project" ? "项目" : "全局"}]  ${w.description || basename(w.file)}`);
					return tell(ctx, `Saved workflows:\n${lines.join("\n")}\n\nRun one: /run-workflow <name> [--args '{"key":"value"}']`);
				}
				const m = /^(\S+)(?:\s+--args\s+([\s\S]+))?$/.exec(text);
				const found = m && saved.find((w) => w.name === m[1]);
				if (found) {
					let parsedArgs = {};
					if (m[2]) {
						try {
							parsedArgs = JSON.parse(m[2].trim());
						} catch (e) {
							return tell(ctx, `Invalid --args JSON: ${e.message}`);
						}
					}
					pi.sendUserMessage(
						`Run the saved workflow "${found.name}" (${found.file}) using the \`run_workflow\` tool with ` +
						`script_path="${found.name}" and args=${JSON.stringify(parsedArgs)}. Summarize the workflow output clearly when done.`,
					);
					return;
				}
				pi.sendUserMessage(
					`Please read the workflow skill (${WORKFLOW_SKILL}) and use the \`run_workflow\` tool to build and execute ` +
					`a deterministic Python workflow script for this task:\n\n${text}`,
				);
			},
		});
	};
}

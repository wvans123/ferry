// Slash commands and do-it-yourself resources.
//
// Ferry keeps the "/" list short. From pi: /new /resume /name /session /compact /model /quit and /mcp.
// Registered here: /help /status /cost /context /config /grill /skills.
// Other Ferry commands (/btw /goal /boost /swarm /run-workflow /teamwork /tasks /loop /phone /rewind /memory /sync /report)
// live in their own modules (see HELP below).
// Your own commands, as Markdown files (the file name is the command; $ARGUMENTS, $1, ${1:-default} take what
// you type after it):
//   <FERRY_HOME>/commands/*.md          everywhere
//   <project>/.ferry/commands/*.md      in that project (also Claude Code's .claude/commands/)
// Skills (folders with a SKILL.md; the model loads them when the task fits, or you call /skill:name):
//   <FERRY_HOME>/skills/   <project>/.ferry/skills/   <project>/.claude/skills/
// Also here: a desktop notification when a long request finishes.
import { steerState } from "./steer.mjs";
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FERRY_HOME, SETTINGS, ADVANCED_SETTINGS, findFerryModel, loadConfig, parseTokens, saveConfig } from "./config.mjs";
import { MODE_LABEL, ruleFiles } from "./permissions.mjs";
import { ruleFilesInUse } from "./prompt.mjs";
import { projectRoot } from "./resources.mjs";

export const HELP = `Ferry commands (type / to pick one; Tab completes)

Conversation   /new  start a new one          /resume  go back to an earlier one
               /name <name>  name this one    /session  file, size and messages of this one
               /compact [what to keep]  summarise the history now, to free up context
               /rewind  go back to one of your messages: conversation, files, or both
               /btw <question>  ask a side question, also while the agent works; not added to the conversation
Work           /goal <objective>  keep working until it is done (/goal pause | resume | clear | budget)
               /boost <problem>   depth-first adversarial falsification loop (/boost status | stop)
               /swarm <task>      parallel peer-to-peer board workers (/swarm status | board | inspect | stop)
               /run-workflow      Python scripted multi-agent pipeline (/run-workflow list | <name>)
               /teamwork <obj>    milestone campaign with Audit Gates (/teamwork status | resume | pause)
               /grill [what]  align on structure and choices   /tasks  background commands and subagents
               /loop [5m] <what>  do this every so often while the window is open (/loop stop [n])
               /phone  push this session's console to the phone: watch, steer, pause the goal, new tasks (/phone off)
Knowledge      /memory  show local memories; /memory search <q> searches all; /memory [user] <text> saves a note
               /skills  what the agent knows   /sync  upload or install skills (/sync upload | install | web)
Information    /context [size]  how full the context is; with a size (400k, 1m, auto) change it
               /cost  tokens and money       /status  server, model, settings, and a quick check
Settings       /config  the useful settings   /model  pick a model   /mcp  MCP servers   /quit
Problems       /report [what went wrong]  the agent writes a report for the Ferry developers; your server posts it

Keys           Shift+Tab   permission mode: ask first > auto-edit > plan > allow all
               Esc  stop the agent        Ctrl+C  clear the input (twice: quit)       Ctrl+D  quit      ?  this help
               Shift+Enter  new line      Ctrl+O  show or hide tool output             Ctrl+T  show or hide thinking
               Ctrl+L  pick a model       Ctrl+G  write the message in your editor     Ctrl+X  copy the last answer
               @file  attach a file       !command  run a command yourself (its output goes to the agent)
While it works Enter  your message goes in at the next step   Enter on empty line  interrupt now (commands get 3 s)
               Alt+Enter  send it after the agent finishes     Alt+Up  take waiting messages back to edit
Your own commands: Markdown files in .ferry/commands/ or ${join(FERRY_HOME, "commands")} (docs/CUSTOMIZE.md)`;

/** Show text to the user: in the terminal UI as a notice, with -p (print mode) on standard output. */
export function tell(ctx, text, level = "info") {
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else process.stdout.write(`${text}\n`);
}

const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));

/** Token and cost totals of a conversation, from its messages (subagents and background tasks included). */
export function usageOf(entries) {
	const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 0 };
	for (const e of entries) {
		const m = e.type === "message" ? e.message : null;
		const u = m?.usage;
		if (!u || !(m.role === "assistant" || m.role === "toolResult")) continue;
		t.input += u.input ?? 0;
		t.output += u.output ?? 0;
		t.cacheRead += u.cacheRead ?? 0;
		t.cacheWrite += u.cacheWrite ?? 0;
		t.cost += u.cost?.total ?? 0;
		if (m.role === "assistant") t.calls++;
	}
	return t;
}

function bar(parts, total, width = 40) {
	const marks = ["#", "=", "-", "+"];
	let out = "";
	parts.forEach(([, n], i) => {
		out += marks[i % marks.length].repeat(Math.round((n / total) * width));
	});
	return `[${out.padEnd(width, ".").slice(0, width)}]`;
}

const mdFiles = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => join(dir, f)) : []);

/** Prompt files: yours, then the project's; a later file with the same name replaces an earlier one. */
export function commandFiles(cwd) {
	const byName = new Map();
	for (const dir of [join(FERRY_HOME, "commands"), join(cwd, ".claude", "commands"), join(cwd, ".ferry", "commands")]) {
		for (const f of mdFiles(dir)) byName.set(f.split(/[\\/]/).pop().toLowerCase(), f);
	}
	return [...byName.values()];
}

// Pi keeps the first skill with a given name. Project skills take precedence over user and built-in skills.
const BUILTIN_SKILLS = join(dirname(fileURLToPath(import.meta.url)), "..", "skills");

export function skillDirs(cwd) {
	const roots = [...new Set([cwd, projectRoot(cwd)])];
	return [...roots.flatMap((root) => [join(root, ".ferry", "skills"), join(root, ".claude", "skills")]),
		join(FERRY_HOME, "skills"), BUILTIN_SKILLS].filter((d) => existsSync(d));
}

function notifyDone(seconds) {
	process.stdout.write("\x07"); // the terminal flashes or beeps (Windows Terminal: the taskbar button)
	if (process.platform === "win32" && process.env.WT_SESSION) {
		const t = "Windows.UI.Notifications";
		const body = `Finished after ${Math.round(seconds)} s`;
		const ps = `[${t}.ToastNotificationManager, ${t}, ContentType = WindowsRuntime] > $null; ` +
			`$x = [${t}.ToastNotificationManager]::GetTemplateContent([${t}.ToastTemplateType]::ToastText01); ` +
			`$x.GetElementsByTagName('text')[0].AppendChild($x.CreateTextNode('${body}')) > $null; ` +
			`[${t}.ToastNotificationManager]::CreateToastNotifier('Ferry').Show([${t}.ToastNotification]::new($x))`;
		execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true }, () => {});
	}
}

/**
 * deps: { status(): lines about the server and model, mode(): current permission mode, agents(cwd),
 *         doctor(): text of `ferry doctor --no-model`, reregister(pi): give pi the models again with new sizes }
 */
export function createCommands(cfg, deps) {
	return (pi) => {
		pi.on("resources_discover", (event) => ({
			promptPaths: commandFiles(event.cwd ?? process.cwd()),
			skillPaths: skillDirs(event.cwd ?? process.cwd()),
		}));

		let started = 0;
		pi.on("before_agent_start", (event, ctx) => {
			if (event.messageType === "user" && !(steerState.redirecting && started)) started = Date.now();
			if (event.messageType === "user" && ctx?.hasUI) ctx.ui.setStatus("ferry-recap", undefined);
		});
		let lastStop = null; // how the last answer ended: an error stops the work
		pi.on("message_end", (e) => {
			if (e.message?.role === "assistant") lastStop = { reason: e.message.stopReason, error: e.message.errorMessage };
		});
		pi.on("agent_settled", (e, ctx) => {
			if (steerState.redirecting) return; // interrupted with a new message: the work goes on
			const secs = (Date.now() - started) / 1000;
			if (ctx?.hasUI && started && cfg.notify !== false && secs >= (cfg.notifyAfterSeconds ?? 30)) notifyDone(secs);
			// a long piece of work: also to the phone (you have probably walked away). Done, or stopped by an error;
			// not when you stopped it yourself (Esc)
			if (ctx?.hasUI && started && !e?.aborted && secs >= (cfg.phoneAfterSeconds ?? 300)) {
				const mins = `after ${Math.round(secs / 60)} min`;
				if (lastStop?.reason === "error") cfg.phone?.("Stopped", `${mins}: ${String(lastStop.error ?? "an error").slice(0, 160)}`, "stopped");
				else {
					// a one-sentence recap of the work (side.mjs; "" when off, failed or slower than 35 s) replaces the plain text;
					// not awaited, so the next request is not held up
					const plain = mins;
					void (async () => {
						const recap = (await cfg.recapText?.(ctx)) || "";
						if (recap) ctx.ui.setStatus("ferry-recap", `recap: ${recap}`);
						cfg.phone?.("Done", recap || plain, "done");
					})();
				}
			}
			started = 0;
			lastStop = null;
		});

		// the server says a model's account is cooling down after "too many requests" (requests wait on the server)
		pi.on("session_start", (_e, ctx) => {
			if (!ctx.hasUI) return;
			// a request that meets the company gateway mid-work: say so while ferry waits for the confirmation
			cfg.onGateway = (text) => ctx.ui.setStatus("ferry-gateway", text);
			cfg.onNote = (text) => ctx.ui.notify(text, "warning"); // e.g. the upload part size got smaller
			cfg.onRoute = (notes) => {
				const n = notes?.[0];
				const named = cfg.showModel !== false; // showModel = false: no model names on the screen
				ctx.ui.setStatus("ferry-route", n ? `${named ? n.model : "the model"} is rate-limited: ${n.seconds}s to go, requests wait on the server` : undefined);
			};
		});

		// "?" on its own shows the help, like Claude Code
		pi.on("input", (event, ctx) => {
			if (String(event.text ?? "").trim() !== "?") return { action: "continue" };
			tell(ctx, HELP);
			return { action: "handled" };
		});

		pi.registerCommand("help", {
			description: "Commands, keys, and the subagents the agent can hand work to",
			handler: async (_a, ctx) => {
				const cwd = ctx.cwd ?? process.cwd();
				const agents = deps.agents(cwd).map((a) => `  ${a.name}: ${a.description.slice(0, 110)}`).join("\n");
				const own = commandFiles(cwd).map((f) => `/${f.split(/[\\/]/).pop().replace(/\.md$/, "")}`);
				tell(ctx, `${HELP}\n${own.length ? `Yours: ${own.join(" ")}\n` : ""}\nSubagents (the agent uses them by itself; ` +
					`add your own in .ferry/agents/):\n${agents}`, "info");
			},
		});

		pi.registerCommand("status", {
			description: "Server, model, permission mode, rules and hooks, and a quick check of the setup",
			handler: async (_a, ctx) => {
				const cwd = ctx.cwd ?? process.cwd();
				const lines = await deps.status();
				const usage = ctx.getContextUsage?.();
				const f = ruleFiles(cwd);
				lines.push(
					`Permission mode: ${MODE_LABEL[deps.mode()]} (Shift+Tab)`,
					`Context: ${usage?.tokens ? `${usage.tokens.toLocaleString()} of ` : ""}${usage?.contextWindow?.toLocaleString() ?? "?"} tokens (/context)`,
					`Tools: ${pi.getActiveTools().join(", ")}`,
					`Permission rules ("always allow" answers; edit to remove): ${f.project}`,
					`  yours for all projects: ${f.user}   the team's: ${f.team}`,
					`Hooks: ${join(FERRY_HOME, "hooks.json")} and .ferry/hooks.json`,
					`Rules in the system prompt (AGENTS.md / CLAUDE.md): ${ruleFilesInUse.used.join(", ") || "none"}`,
					...(ruleFilesInUse.skipped.length ? [`  left out (in folders above the project; rulesFromParents = true takes them): ${ruleFilesInUse.skipped.join(", ")}`] : []),
					"",
					"Checking the setup...",
				);
				tell(ctx, lines.join("\n"), "info");
				tell(ctx, await deps.doctor(), "info");
			},
		});

		pi.registerCommand("cost", {
			description: "Tokens and money spent in this conversation",
			handler: async (_a, ctx) => {
				const u = usageOf(ctx.sessionManager.getBranch());
				const total = u.input + u.cacheRead + u.cacheWrite;
				const lines = [
					`Model calls: ${u.calls}`,
					`Input: ${fmt(total)} tokens (${fmt(u.cacheRead)} from the cache${total ? `, ${Math.round((u.cacheRead / total) * 100)}%` : ""}${u.cacheWrite ? `, ${fmt(u.cacheWrite)} written to it` : ""})`,
					`Output: ${fmt(u.output)} tokens`,
					u.cost > 0 ? `Cost: $${u.cost.toFixed(u.cost < 1 ? 4 : 2)}` : "Cost: unknown (set the model's prices in the server's admin page)",
					"All conversations, by day, project and model: the server's admin page > 用量和费用",
				];
				tell(ctx, lines.join("\n"), "info");
			},
		});

		const SIZES = [64e3, 128e3, 200e3, 256e3, 300e3, 400e3, 500e3, 600e3, 800e3, 1e6];
		pi.registerCommand("context", {
			description: "How full the context is, and how big it may get for this model (up to what the server allows)",
			getArgumentCompletions: (prefix) => ["auto", "128k", "200k", "300k", "400k", "1m"].filter((x) => x.startsWith(prefix.trim()))
				.map((x) => ({ value: x, label: x })),
			handler: async (args, ctx) => {
				const want = String(args ?? "").trim().toLowerCase();
				if (want) return setContext(want, ctx);
				const usage = ctx.getContextUsage?.();
				const windowSize = usage?.contextWindow ?? ctx.model?.contextWindow ?? 128000;
				const sys = Math.round((ctx.getSystemPrompt?.() ?? "").length / 4);
				const tools = Math.round(JSON.stringify(pi.getAllTools().filter((t) => pi.getActiveTools().includes(t.name))
					.map((t) => [t.name, t.description, t.parameters])).length / 4);
				const used = usage?.tokens ?? sys + tools;
				const conv = Math.max(0, used - sys - tools);
				const parts = [["system prompt (rules, memory index, AGENTS.md)", sys], ["tool definitions", tools], ["conversation", conv]];
				const own = loadConfig().contextWindow?.[ctx.model?.id];
				const max = deps.serverWindow(ctx.model?.id) ?? windowSize;
				const lines = [
					`${bar(parts, windowSize)} ${fmt(used)} of ${fmt(windowSize)} tokens (${Math.round((used / windowSize) * 100)}%)`,
					...parts.map(([name, n], i) => `  ${["#", "=", "-"][i]} ${name}: ${fmt(n)}`),
					`  . free: ${fmt(Math.max(0, windowSize - used))}`,
					`Size: ${fmt(windowSize)} (${own ? "your choice" : "the server's setting"}; this model takes up to ${fmt(max)}).`,
					"When it gets full, older parts are summarised automatically; /compact does it now.",
				];
				if (!ctx.hasUI) return tell(ctx, lines.join("\n"));
				// pick a size right here: the usual ones up to what the server allows
				const options = [`Keep ${fmt(windowSize)}`, ...SIZES.filter((n) => n < max && n !== windowSize).map((n) => fmt(n)),
					`${fmt(max)} (the most this model takes${own ? "; back to the server's setting" : ""})`];
				const pick = await ctx.ui.select(`${lines.join("\n")}\n\nContext size for ${ctx.model?.id}: smaller is cheaper per ` +
					"request and summarises sooner; bigger keeps more history.", options);
				if (!pick || pick.startsWith("Keep")) return;
				return setContext(pick.includes("the most") ? "auto" : pick, ctx);
			},
		});

		async function setContext(want, ctx) {
			const model = ctx.model;
			if (!model) return tell(ctx, "No model selected", "warning");
			const all = { ...(loadConfig().contextWindow ?? {}) };
			const max = deps.serverWindow(model.id);
			let n = 0;
			if (want !== "auto" && want !== "reset" && want !== "max") {
				n = parseTokens(want);
				if (!n || n < 16000) return tell(ctx, "Usage: /context 300k  (or 128k, 1m; auto = the most the server allows). At least 16k.", "warning");
				if (max && n > max) return tell(ctx, `${model.id} takes at most ${fmt(max)} tokens (the server's setting). ` +
					"Pick a smaller size, or raise it on the server's admin page first.", "warning");
				if (max && n === max) n = 0;
			}
			if (n) all[model.id] = n;
			else delete all[model.id];
			saveConfig({ contextWindow: all });
			cfg.contextWindow = all;
			deps.reregister(pi, cfg);
			deps.compactReserves?.(cfg); // the summary threshold follows the new size
			const fresh = findFerryModel(ctx.modelRegistry, model.id);
			if (fresh) await pi.setModel(fresh);
			const size = fresh?.contextWindow ?? n;
			tell(ctx, `Context size for ${model.id}: ${fmt(size)} tokens${n ? "" : " (the most the server allows)"}. ` +
				"Smaller is cheaper per request and summarises sooner; bigger keeps more history.", "info");
			// pi reads its settings file at start: a reload makes it use the new summary threshold now
			if (ctx.hasUI) await ctx.reload?.().catch(() => {});
		}

		pi.registerCommand("config", {
			description: "Ferry's settings: pick one to change it",
			handler: async (_args, ctx) => {
				for (;;) {
					const cur = loadConfig();
					const show = (k) => {
						const v = cur[k];
						return `${k} = ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : JSON.stringify(v)}`;
					};
					const keys = Object.keys(SETTINGS);
					const pick = await ctx.ui.select("Ferry settings (pick one to change it; most apply the next time you start ferry)",
						[...keys.map(show), "More settings...", "Done"]);
					if (!pick || pick === "Done") return;
					let key = pick.split(" = ")[0];
					if (pick === "More settings...") {
						const more = await ctx.ui.select("More settings", [...Object.keys(ADVANCED_SETTINGS).map(show), "Back"]);
						if (!more || more === "Back") continue;
						key = more.split(" = ")[0];
					}
					const [type, why, choices] = SETTINGS[key] ?? ADVANCED_SETTINGS[key] ?? [];
					if (!type) continue;
					let value;
					if (type === "boolean") {
						const on = await ctx.ui.select(`${key}: ${why}`, ["on", "off"]);
						if (!on) continue;
						value = on === "on";
					} else if (choices) {
						const c = await ctx.ui.select(`${key}: ${why}`, choices);
						if (!c) continue;
						value = c.split(" ")[0];
					} else {
						const raw = await ctx.ui.input(`${key}: ${why}`, Array.isArray(cur[key]) ? cur[key].join(",") : String(cur[key] ?? ""));
						if (raw === undefined) continue;
						value = raw.trim();
						if (type === "number") value = Number(value) || 0;
						else if (type === "list") value = value ? value.split(",").map((x) => x.trim()).filter(Boolean) : [];
					}
					saveConfig({ [key]: value });
					if (key === "thinking") pi.setThinkingLevel(value);
					tell(ctx, `${key} = ${JSON.stringify(value)} (saved)`, "info");
				}
			},
		});

		pi.registerCommand("grill", {
			description: "Align on structure, scope and design choices via ask_user before building: /grill [what to plan]",
			handler: async (args, ctx) => {
				const topic = String(args ?? "").trim();
				const cwd = ctx.cwd ?? process.cwd();
				const skillFile = skillDirs(cwd).map((d) => join(d, "grill", "SKILL.md")).find(existsSync) ?? "";
				const instruction = `Follow the grill skill${skillFile ? ` (${skillFile})` : ""}: inspect relevant files in the workspace first, ` +
					"then interview me with ask_user (2 to 4 concrete questions per batch, with options and your recommendation) to resolve " +
					"project structure, scope, and key design choices before making any edits." +
					(topic ? `\n\nRequest to align on:\n${topic}` : "\n\nAlign on the current plan or project in this conversation.");
				pi.sendUserMessage(instruction);
			},
		});

		pi.registerCommand("skills", {
			description: "List loaded skills, or install/upload/web via /skills install [name] | /skills upload [name] | /skills web",
			getArgumentCompletions: (prefix) => ["install", "upload", "web", "status"].filter((x) => x.startsWith(prefix.trim()))
				.map((x) => ({ value: x, label: x })),
			handler: async (args, ctx) => {
				const raw = String(args ?? "").trim();
				if (/^(install|upload|push|pull|web|status|sync)(\s|$)/i.test(raw) && cfg.runSyncCommand) {
					const forwarded = raw.replace(/^sync\s*/i, "");
					return cfg.runSyncCommand(forwarded, ctx);
				}
				const skills = ctx.getSystemPromptOptions?.().skills ?? [];
				const homeSkills = join(FERRY_HOME, "skills").toLowerCase();
				const builtinDir = BUILTIN_SKILLS.toLowerCase();
				const tagOf = (fp) => {
					const low = String(fp ?? "").toLowerCase();
					if (low.startsWith(builtinDir)) return "[内置]";
					if (low.startsWith(homeSkills)) return "[全局]";
					return "[项目]";
				};
				const list = skills.map((s) => `  ${tagOf(s.filePath)} ${s.name}: ${String(s.description ?? "").slice(0, 96)}`).join("\n") || "  (none)";
				tell(ctx, `${list}\n\nThe agent reads a skill by itself when a task fits; /skill:<name> calls one.\n` +
					`Sync across computers (full folder incl. scripts/): /sync upload [name]  |  /sync install [name] (global ${join(FERRY_HOME, "skills")} or project .ferry/skills/).`, "info");
			},
		});
	};
}

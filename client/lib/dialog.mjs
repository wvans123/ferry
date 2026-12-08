// Viewport-fitted interactive selector dialog for Ferry's TUI.
//
// Pi's built-in ExtensionSelectorComponent renders the entire `title` text above `options` with no height cap.
// Whenever a permission command or skill-sync preview exceeds the terminal's height, the bottom choice buttons get
// clipped off-screen (or overflow terminal scrollback) and ↑/↓ or the mouse wheel cannot reach them.
//
// FerrySelectDialog guarantees `render(width).length <= terminal.rows - 5` on every frame:
//   - Choice buttons stay pinned and visible at the bottom, automatically wrapping long labels onto multiple
//     lines with hanging indent instead of truncating them to one line.
//   - Long `title` details sit inside an internal scrollable window above the buttons:
//     ←/→, PgUp/PgDn, Home/End, `[`/`]` and mouse wheel scroll the details; ↑/↓ and 1-9 move between buttons.
// FerryInputDialog wraps pi-tui's multi-line Editor for `ui.input` so free-text answers auto-wrap as you type.
import {
	CURSOR_MARKER,
	Editor,
	matchesKey,
	replaceControlCharacters,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const PATCHED = new WeakSet();

/** Split and wrap multi-line text to `width` columns, preserving blank lines. */
export function wrapBodyLines(text, width) {
	const safeWidth = Math.max(4, Math.floor(width));
	const rawLines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
	const out = [];
	for (const raw of rawLines) {
		const clean = replaceControlCharacters(raw);
		if (!clean) {
			out.push("");
			continue;
		}
		const wrapped = wrapTextWithAnsi(clean, safeWidth);
		if (wrapped.length) out.push(...wrapped);
		else out.push("");
	}
	return out.length ? out : [""];
}

/** Wrap a single choice label into 1+ lines with hanging indent aligned under its number or checkbox prefix. */
export function wrapOptionText(rawOption, index, safeWidth, numbered) {
	const singleLine = replaceControlCharacters(String(rawOption ?? "").replace(/\s*\n\s*/g, " ").trim());
	const hasOwnLead = /^(?:\d+[.)]\s+|\[[ xX✓]\]\s+)/.exec(singleLine);
	const lead = numbered && !hasOwnLead ? `${index + 1}. ` : (hasOwnLead ? hasOwnLead[0] : "");
	const body = numbered && !hasOwnLead ? singleLine : (hasOwnLead ? singleLine.slice(lead.length) : singleLine);
	// Left gutter is 3 cols (" → " or "   ") plus `lead` width.
	const leadW = visibleWidth(lead);
	const leftCols = Math.min(3 + leadW, Math.max(3, Math.floor(safeWidth / 2)));
	const textWidth = Math.max(4, safeWidth - leftCols);
	const wrapped = body ? wrapTextWithAnsi(body, textWidth) : [""];
	const lines = wrapped.length ? wrapped : [""];
	return { lead, contIndent: " ".repeat(leftCols), lines };
}

/** Pick contiguous [start, end) around selectedIndex whose total wrapped rows fit within `rowBudget`. */
function windowOptionsByRows(optHeights, selectedIndex, rowBudget) {
	const n = optHeights.length;
	if (!n) return { start: 0, end: 0, hasOverflow: false, usableRows: rowBudget };
	const total = optHeights.reduce((sum, h) => sum + h, 0);
	if (total <= rowBudget) return { start: 0, end: n, hasOverflow: false, usableRows: rowBudget };
	// Reserve 1 row for the "(选项 X/Y，↑↓ 继续翻选)" indicator when not all options fit.
	const usableRows = Math.max(1, rowBudget - 1);
	const clampedIdx = Math.max(0, Math.min(selectedIndex, n - 1));
	let start = clampedIdx;
	let end = clampedIdx + 1;
	let used = Math.min(optHeights[clampedIdx], usableRows);
	let expandUp = true;
	while (start > 0 || end < n) {
		let grew = false;
		if (expandUp && start > 0 && used + optHeights[start - 1] <= usableRows) {
			start -= 1;
			used += optHeights[start];
			grew = true;
		} else if (!expandUp && end < n && used + optHeights[end] <= usableRows) {
			used += optHeights[end];
			end += 1;
			grew = true;
		} else if (start > 0 && used + optHeights[start - 1] <= usableRows) {
			start -= 1;
			used += optHeights[start];
			grew = true;
		} else if (end < n && used + optHeights[end] <= usableRows) {
			used += optHeights[end];
			end += 1;
			grew = true;
		}
		if (!grew) break;
		expandUp = !expandUp;
	}
	return { start, end, hasOverflow: start > 0 || end < n, usableRows };
}

export class FerrySelectDialog {
	constructor(title, options, { tui, theme, keybindings, done, timeout }) {
		this.baseTitle = String(title ?? "");
		this.options = options;
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.done = done;
		this.selectedIndex = 0;
		this.bodyScroll = 0;
		this.lastLayout = { bodyLines: 1, bodyMaxRows: 1, optStart: 0, optEnd: options.length, optRowStart: 0, optRowEnd: 0, optRowMap: [] };
		this.remainingSeconds = timeout && timeout > 0 ? Math.ceil(timeout / 1000) : 0;
		this.timer = null;
		if (this.remainingSeconds > 0) {
			this.timer = setInterval(() => {
				this.remainingSeconds -= 1;
				if (this.remainingSeconds <= 0) {
					this.dispose();
					this.done(undefined);
				} else {
					this.tui?.requestRender?.();
				}
			}, 1000);
			this.timer.unref?.();
		}
	}

	fg(color, text) {
		return this.theme?.fg ? this.theme.fg(color, text) : text;
	}

	bold(text) {
		return this.theme?.bold ? this.theme.bold(text) : text;
	}

	termRows() {
		const r = this.tui?.terminal?.rows ?? process.stdout?.rows ?? 28;
		return Number.isFinite(r) && r > 0 ? r : 28;
	}

	render(width) {
		const safeWidth = Math.max(12, Math.floor(width));
		const innerWidth = Math.max(8, safeWidth - 2);
		// Keep at least 5 rows for footer/status/context so the dialog always fits within one viewport.
		const maxTotalRows = Math.max(9, this.termRows() - 5);

		// Reserve 4 chrome rows: top border, separator/scroll bar, key hints, bottom border.
		const availContentRows = Math.max(5, maxTotalRows - 4);
		const titleText = this.remainingSeconds > 0 ? `${this.baseTitle} (${this.remainingSeconds}s)` : this.baseTitle;
		const bodyAll = wrapBodyLines(titleText, innerWidth);

		const numbered = this.options.length <= 9;
		const wrappedOpts = this.options.map((opt, idx) => wrapOptionText(opt, idx, safeWidth, numbered));
		const optHeights = wrappedOpts.map((w) => w.lines.length);
		const totalOptRows = optHeights.reduce((sum, h) => sum + h, 0);

		// Dynamic budget split: short question + long options gives spare vertical space to wrapped options;
		// long details (e.g. /sync diff or multi-line bash approval) keep short buttons pinned and scroll details.
		let bodyMaxRows;
		let optRowBudget;
		if (bodyAll.length + totalOptRows <= availContentRows) {
			bodyMaxRows = bodyAll.length;
			optRowBudget = totalOptRows;
		} else if (totalOptRows <= Math.max(2, Math.floor(availContentRows * 0.55))) {
			optRowBudget = totalOptRows;
			bodyMaxRows = Math.max(2, availContentRows - optRowBudget);
		} else if (bodyAll.length <= Math.max(2, availContentRows - 3)) {
			bodyMaxRows = bodyAll.length;
			optRowBudget = Math.max(3, availContentRows - bodyMaxRows);
		} else {
			bodyMaxRows = Math.max(2, Math.floor(availContentRows * 0.42));
			optRowBudget = Math.max(3, availContentRows - bodyMaxRows);
		}

		const { start: optStart, end: optEnd, hasOverflow: hasOptOverflow, usableRows: optUsableRows } =
			windowOptionsByRows(optHeights, this.selectedIndex, optRowBudget);

		const maxScroll = Math.max(0, bodyAll.length - bodyMaxRows);
		if (this.bodyScroll > maxScroll) this.bodyScroll = maxScroll;
		if (this.bodyScroll < 0) this.bodyScroll = 0;

		const bodySlice = bodyAll.slice(this.bodyScroll, this.bodyScroll + bodyMaxRows);
		const hasBodyOverflow = bodyAll.length > bodyMaxRows;

		const lines = [];
		const pushLine = (raw, withCursor = false) => {
			const clean = withCursor ? raw.replaceAll(CURSOR_MARKER, "") : raw;
			const fitted = visibleWidth(clean) > safeWidth ? truncateToWidth(clean, safeWidth, "…") : clean;
			lines.push(withCursor ? `${CURSOR_MARKER}${fitted}` : fitted);
		};

		// 1. Top border
		pushLine(this.fg("border", "─".repeat(safeWidth)));

		// 2. Body lines (first line highlighted as header; rest readable text)
		bodySlice.forEach((bLine, idx) => {
			const globalIdx = this.bodyScroll + idx;
			const styled = globalIdx === 0 ? this.fg("accent", this.bold(bLine)) : this.fg("text", bLine);
			pushLine(` ${styled}`);
		});

		// 3. Separator / body scroll indicator right above the choice buttons
		if (hasBodyOverflow) {
			const from = this.bodyScroll + 1;
			const to = Math.min(bodyAll.length, this.bodyScroll + bodySlice.length);
			pushLine(this.fg("warning", ` ── 详情第 ${from}-${to} / ${bodyAll.length} 行（←/→ 或 PgUp/PgDn 或滚轮翻页） ──`));
		} else {
			lines.push("");
		}

		// 4. Always-visible multi-line wrapped choice buttons
		const optRowStart = lines.length;
		const optRowMap = [];
		let rowsRemaining = optUsableRows;
		for (let i = optStart; i < optEnd && rowsRemaining > 0; i++) {
			const isSelected = i === this.selectedIndex;
			const { lead, contIndent, lines: oLines } = wrappedOpts[i];
			const take = Math.min(oLines.length, rowsRemaining);
			const clipped = take < oLines.length;
			for (let j = 0; j < take; j++) {
				let seg = oLines[j];
				if (clipped && j === take - 1) {
					const maxSegW = Math.max(4, safeWidth - visibleWidth(j === 0 ? `   ${lead}` : contIndent));
					seg = truncateToWidth(`${seg}…`, maxSegW, "…");
				}
				if (j === 0) {
					if (isSelected) {
						pushLine(` ${this.fg("accent", "→ ")}${this.fg("accent", this.bold(`${lead}${seg}`))}`, true);
					} else {
						pushLine(`   ${this.fg("text", `${lead}${seg}`)}`);
					}
				} else if (isSelected) {
					pushLine(`${contIndent}${this.fg("accent", this.bold(seg))}`);
				} else {
					pushLine(`${contIndent}${this.fg("text", seg)}`);
				}
				optRowMap.push(i);
			}
			rowsRemaining -= take;
		}
		const optRowEnd = lines.length;
		if (hasOptOverflow) {
			pushLine(this.fg("muted", `   (选项 ${this.selectedIndex + 1}/${this.options.length}，↑↓ 继续翻选)`));
		}

		// 5. Keybinding hints + bottom border
		const hintParts = ["↑↓ 选按钮"];
		if (numbered) hintParts.push(`1-${this.options.length} 快选`);
		if (hasBodyOverflow) hintParts.push("←→/滚轮 翻看详情");
		hintParts.push("Enter 确认", "Esc 取消");
		pushLine(this.fg("muted", ` ${hintParts.join("  •  ")}`));
		pushLine(this.fg("border", "─".repeat(safeWidth)));

		this.lastLayout = {
			bodyLines: bodyAll.length,
			bodyMaxRows,
			maxScroll,
			optStart,
			optEnd,
			optRowStart,
			optRowEnd,
			optRowMap,
		};
		return lines;
	}

	scrollBodyBy(delta) {
		const maxScroll = Math.max(0, (this.lastLayout.bodyLines ?? 1) - (this.lastLayout.bodyMaxRows ?? 1));
		if (maxScroll <= 0) return false;
		const next = Math.max(0, Math.min(maxScroll, this.bodyScroll + delta));
		if (next === this.bodyScroll) return false;
		this.bodyScroll = next;
		return true;
	}

	moveSelection(delta) {
		const n = this.options.length;
		if (!n) return;
		this.selectedIndex = (this.selectedIndex + delta + n) % n;
	}

	handleMouse(event) {
		if (!event || !this.options.length) return undefined;
		if (event.type === "wheel" && event.wheelDelta) {
			const step = event.wheelDelta < 0 ? -1 : 1;
			const overOptions = typeof event.y === "number" && event.y >= this.lastLayout.optRowStart;
			const hasOptOverflow = this.lastLayout.optStart > 0 || this.lastLayout.optEnd < this.options.length;
			if (!overOptions && this.scrollBodyBy(step * 3)) {
				return { handled: true, render: true };
			}
			if (hasOptOverflow || overOptions) {
				this.moveSelection(step);
				return { handled: true, render: true };
			}
			if (this.scrollBodyBy(step * 3)) {
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}
		if (event.button === "left" && (event.type === "press" || event.type === "click")) {
			const row = event.y;
			if (typeof row === "number" && row >= this.lastLayout.optRowStart && row < this.lastLayout.optRowEnd) {
				const mapped = this.lastLayout.optRowMap?.[row - this.lastLayout.optRowStart];
				const idx = typeof mapped === "number" ? mapped : (this.lastLayout.optStart + (row - this.lastLayout.optRowStart));
				if (idx >= 0 && idx < this.options.length) {
					this.selectedIndex = idx;
					if (event.type === "click") {
						const chosen = this.options[idx];
						this.dispose();
						this.done(chosen);
					}
					return { handled: true, focus: true, render: true };
				}
			}
		}
		return undefined;
	}

	handleInput(data) {
		const kb = this.keybindings;
		const pageStep = Math.max(1, (this.lastLayout.bodyMaxRows ?? 6) - 1);
		const hasBodyOverflow = (this.lastLayout.bodyLines ?? 0) > (this.lastLayout.bodyMaxRows ?? 1);

		if (kb?.matches?.(data, "tui.select.cancel") || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.dispose();
			this.done(undefined);
			return;
		}
		if (kb?.matches?.(data, "tui.select.confirm") || data === "\r" || data === "\n" || matchesKey(data, "enter")) {
			const selected = this.options[this.selectedIndex];
			this.dispose();
			this.done(selected);
			return;
		}
		if (kb?.matches?.(data, "tui.select.up") || matchesKey(data, "up") || data === "k") {
			this.moveSelection(-1);
			return;
		}
		if (kb?.matches?.(data, "tui.select.down") || matchesKey(data, "down") || data === "j") {
			this.moveSelection(1);
			return;
		}
		if (matchesKey(data, "left") || data === "[") {
			this.scrollBodyBy(-pageStep);
			return;
		}
		if (matchesKey(data, "right") || data === "]") {
			this.scrollBodyBy(pageStep);
			return;
		}
		if (matchesKey(data, "pageUp") || kb?.matches?.(data, "tui.select.pageUp")) {
			if (!hasBodyOverflow || !this.scrollBodyBy(-pageStep)) {
				this.selectedIndex = Math.max(0, this.selectedIndex - 6);
			}
			return;
		}
		if (matchesKey(data, "pageDown") || kb?.matches?.(data, "tui.select.pageDown")) {
			if (!hasBodyOverflow || !this.scrollBodyBy(pageStep)) {
				this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 6);
			}
			return;
		}
		if (matchesKey(data, "home") || data === "g") {
			this.bodyScroll = 0;
			return;
		}
		if (matchesKey(data, "end") || data === "G") {
			this.bodyScroll = Math.max(0, (this.lastLayout.bodyLines ?? 1) - (this.lastLayout.bodyMaxRows ?? 1));
			return;
		}
		if (/^[1-9]$/.test(data)) {
			const idx = Number(data) - 1;
			if (idx < this.options.length) this.selectedIndex = idx;
		}
	}

	invalidate() {}

	dispose() {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
}

/** Run FerrySelectDialog when ui.custom is available; fall back to native ui.select in unit-test mocks. */
export async function selectDialog(ui, title, options, opts, fallbackSelect) {
	if (!Array.isArray(options) || options.length === 0) return undefined;
	if (opts?.signal?.aborted) return undefined;
	if (typeof ui?.custom !== "function") {
		return fallbackSelect ? fallbackSelect(title, options, opts) : ui?.select?.(title, options, opts);
	}
	return new Promise((resolve) => {
		let closeFn = null;
		let dialog = null;
		let settled = false;
		const finish = (val) => {
			if (settled) return;
			settled = true;
			opts?.signal?.removeEventListener("abort", onAbort);
			dialog?.dispose();
			resolve(val);
		};
		const onAbort = () => {
			if (closeFn) closeFn(undefined);
			else finish(undefined);
		};
		opts?.signal?.addEventListener("abort", onAbort, { once: true });
		ui.custom((tui, theme, keybindings, done) => {
			closeFn = done;
			dialog = new FerrySelectDialog(title, options, {
				tui,
				theme,
				keybindings,
				timeout: opts?.timeout,
				done: (val) => {
					done(val);
					finish(val);
				},
			});
			if (opts?.signal?.aborted) queueMicrotask(() => done(undefined));
			return dialog;
		}, { blocked: { kind: "question", message: String(title ?? "").slice(0, 200) } }).then(finish, () => finish(undefined));
	});
}

export class FerryMultiSelectDialog extends FerrySelectDialog {
	constructor(title, itemLabels, { tui, theme, keybindings, done, timeout, allIndices = [], allLabel = null }) {
		super(title, [], { tui, theme, keybindings, done, timeout });
		this.itemLabels = itemLabels;
		this.allIndices = allIndices;
		this.allLabel = allLabel;
		this.checked = new Set();
		this.rebuildOptions();
	}

	hasTopAction() {
		return Boolean(this.allLabel) || this.checked.size > 0;
	}

	rebuildOptions() {
		const top = this.checked.size > 0
			? `确认所选（共 ${this.checked.size} 个 Skill）`
			: this.allLabel;
		this.options = [
			...(top ? [top] : []),
			...this.itemLabels.map((lab, idx) => `${this.checked.has(idx) ? "[✓]" : "[ ]"} ${lab}`),
			"取消",
		];
		if (this.selectedIndex >= this.options.length) {
			this.selectedIndex = Math.max(0, this.options.length - 1);
		}
	}

	itemIndexAtRow(optIdx) {
		const offset = this.hasTopAction() ? 1 : 0;
		const idx = optIdx - offset;
		return idx >= 0 && idx < this.itemLabels.length ? idx : -1;
	}

	toggleAtRow(optIdx) {
		const hadTop = this.hasTopAction();
		const itemIdx = this.itemIndexAtRow(optIdx);
		if (itemIdx >= 0) {
			if (this.checked.has(itemIdx)) this.checked.delete(itemIdx);
			else this.checked.add(itemIdx);
			this.rebuildOptions();
			const nowTop = this.hasTopAction();
			if (!hadTop && nowTop) this.selectedIndex += 1;
			else if (hadTop && !nowTop) this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			return true;
		}
		if (hadTop && optIdx === 0) {
			this.toggleAll();
			return true;
		}
		return false;
	}

	toggleAll() {
		const hadTop = this.hasTopAction();
		const pool = this.allIndices.length ? this.allIndices : this.itemLabels.map((_, i) => i);
		const allOn = pool.length > 0 && pool.every((i) => this.checked.has(i));
		if (allOn) this.checked.clear();
		else for (const i of pool) this.checked.add(i);
		this.rebuildOptions();
		const nowTop = this.hasTopAction();
		if (!hadTop && nowTop) this.selectedIndex += 1;
		else if (hadTop && !nowTop) this.selectedIndex = Math.max(0, this.selectedIndex - 1);
	}

	confirmSelection() {
		const cancelRow = this.options.length - 1;
		if (this.selectedIndex === cancelRow) {
			this.dispose();
			this.done(null);
			return;
		}
		if (this.checked.size > 0) {
			const res = [...this.checked].sort((a, b) => a - b);
			this.dispose();
			this.done(res);
			return;
		}
		if (this.hasTopAction() && this.selectedIndex === 0) {
			const res = [...this.allIndices];
			this.dispose();
			this.done(res);
			return;
		}
		const itemIdx = this.itemIndexAtRow(this.selectedIndex);
		this.dispose();
		this.done(itemIdx >= 0 ? [itemIdx] : null);
	}

	render(width) {
		const lines = super.render(width);
		if (lines.length >= 2) {
			const safeWidth = Math.max(12, Math.floor(width));
			const hint = " ↑↓ 移动  •  Space 勾选多个  •  a 全选变更/清空  •  Enter 确认  •  Esc 取消";
			const fitted = visibleWidth(hint) > safeWidth ? truncateToWidth(hint, safeWidth, "…") : hint;
			lines[lines.length - 2] = this.fg("muted", fitted);
		}
		return lines;
	}

	handleMouse(event) {
		if (event?.button === "left" && event.type === "click") {
			const row = event.y;
			if (typeof row === "number" && row >= this.lastLayout.optRowStart && row < this.lastLayout.optRowEnd) {
				const mapped = this.lastLayout.optRowMap?.[row - this.lastLayout.optRowStart];
				const optIdx = typeof mapped === "number" ? mapped : (this.lastLayout.optStart + (row - this.lastLayout.optRowStart));
				if (optIdx >= 0 && optIdx < this.options.length) {
					this.selectedIndex = optIdx;
					if (this.itemIndexAtRow(optIdx) >= 0) {
						this.toggleAtRow(optIdx);
						return { handled: true, focus: true, render: true };
					}
					this.confirmSelection();
					return { handled: true, focus: true, render: true };
				}
			}
		}
		return super.handleMouse(event);
	}

	handleInput(data) {
		const kb = this.keybindings;
		if (kb?.matches?.(data, "tui.select.cancel") || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.dispose();
			this.done(null);
			return;
		}
		if (data === " " || matchesKey(data, "space")) {
			this.toggleAtRow(this.selectedIndex);
			return;
		}
		if (data === "a" || data === "A") {
			this.toggleAll();
			return;
		}
		if (kb?.matches?.(data, "tui.select.confirm") || data === "\r" || data === "\n" || matchesKey(data, "enter")) {
			this.confirmSelection();
			return;
		}
		super.handleInput(data);
	}
}

/** Multi-select checkbox dialog returning selected indices (`number[]`), or `null` when cancelled. */
export async function multiSelectDialog(ui, title, itemLabels, opts = {}) {
	if (!Array.isArray(itemLabels) || itemLabels.length === 0) return null;
	if (opts?.signal?.aborted) return null;
	const allIndices = opts.allIndices ?? [];
	const allLabel = opts.allLabel ?? null;
	if (typeof ui?.custom !== "function") {
		const menu = [...(allLabel ? [allLabel] : []), ...itemLabels, "取消"];
		const pick = await ui?.select?.(title, menu, opts);
		if (!pick || pick === "取消") return null;
		if (allLabel && pick === allLabel) return [...allIndices];
		const idx = itemLabels.indexOf(pick);
		return idx >= 0 ? [idx] : null;
	}
	return new Promise((resolve) => {
		let closeFn = null;
		let dialog = null;
		let settled = false;
		const finish = (val) => {
			if (settled) return;
			settled = true;
			opts?.signal?.removeEventListener("abort", onAbort);
			dialog?.dispose();
			resolve(val ?? null);
		};
		const onAbort = () => {
			if (closeFn) closeFn(null);
			else finish(null);
		};
		opts?.signal?.addEventListener("abort", onAbort, { once: true });
		ui.custom((tui, theme, keybindings, done) => {
			closeFn = done;
			dialog = new FerryMultiSelectDialog(title, itemLabels, {
				tui,
				theme,
				keybindings,
				timeout: opts?.timeout,
				allIndices,
				allLabel,
				done: (val) => {
					done(val);
					finish(val);
				},
			});
			if (opts?.signal?.aborted) queueMicrotask(() => done(null));
			return dialog;
		}, { blocked: { kind: "question", message: String(title ?? "").slice(0, 200) } }).then(finish, () => finish(null));
	});
}

export class FerryInputDialog {
	constructor(title, placeholder, { tui, theme, keybindings, done, timeout, initialValue } = {}) {
		this.baseTitle = String(title ?? "");
		this.placeholder = String(placeholder ?? "").trim();
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.done = done;
		this.titleScroll = 0;
		this.lastLayout = { titleLines: 1, titleMaxRows: 1, editorRowStart: 0, editorRowEnd: 0 };
		this._focused = false;
		const id = (s) => s;
		const editorTui = tui?.terminal ? tui : {
			terminal: { rows: this.termRows(), columns: process.stdout?.columns ?? 80 },
			requestRender: () => tui?.requestRender?.(),
		};
		this.editor = new Editor(editorTui, {
			borderColor: (s) => this.fg("border", s),
			selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id },
		}, { paddingX: 1 });
		if (initialValue !== undefined && initialValue !== null) {
			this.editor.setText(String(initialValue));
		}
		this.editor.onSubmit = (text) => {
			this.dispose();
			this.done(text);
		};
		this.remainingSeconds = timeout && timeout > 0 ? Math.ceil(timeout / 1000) : 0;
		this.timer = null;
		if (this.remainingSeconds > 0) {
			this.timer = setInterval(() => {
				this.remainingSeconds -= 1;
				if (this.remainingSeconds <= 0) {
					this.dispose();
					this.done(undefined);
				} else {
					this.tui?.requestRender?.();
				}
			}, 1000);
			this.timer.unref?.();
		}
	}

	get focused() {
		return this._focused;
	}

	set focused(value) {
		this._focused = Boolean(value);
		this.editor.focused = this._focused;
	}

	fg(color, text) {
		return this.theme?.fg ? this.theme.fg(color, text) : text;
	}

	bold(text) {
		return this.theme?.bold ? this.theme.bold(text) : text;
	}

	termRows() {
		const r = this.tui?.terminal?.rows ?? process.stdout?.rows ?? 28;
		return Number.isFinite(r) && r > 0 ? r : 28;
	}

	render(width) {
		const safeWidth = Math.max(16, Math.floor(width));
		const innerWidth = Math.max(8, safeWidth - 2);
		const maxTotalRows = Math.max(9, this.termRows() - 5);

		const editorLines = this.editor.render(safeWidth);
		const showPlaceholder = Boolean(this.placeholder);
		// Reserve: top border (1) + editor lines + optional placeholder hint (1) + key hint (1) + bottom border (1)
		const fixedRows = 3 + editorLines.length + (showPlaceholder ? 1 : 0);
		const titleText = this.remainingSeconds > 0 ? `${this.baseTitle} (${this.remainingSeconds}s)` : this.baseTitle;
		const titleAll = wrapBodyLines(titleText, innerWidth);
		const titleMaxRows = Math.max(1, maxTotalRows - fixedRows);
		const hasTitleOverflow = titleAll.length > titleMaxRows;
		const titleBudget = hasTitleOverflow ? Math.max(1, titleMaxRows - 1) : titleMaxRows;
		const maxScroll = Math.max(0, titleAll.length - titleBudget);
		if (this.titleScroll > maxScroll) this.titleScroll = maxScroll;
		if (this.titleScroll < 0) this.titleScroll = 0;
		const titleSlice = titleAll.slice(this.titleScroll, this.titleScroll + titleBudget);

		const lines = [];
		const pushLine = (raw) => {
			const fitted = visibleWidth(raw) > safeWidth ? truncateToWidth(raw, safeWidth, "…") : raw;
			lines.push(fitted);
		};

		pushLine(this.fg("border", "─".repeat(safeWidth)));
		titleSlice.forEach((tLine, idx) => {
			const globalIdx = this.titleScroll + idx;
			const styled = globalIdx === 0 ? this.fg("accent", this.bold(tLine)) : this.fg("text", tLine);
			pushLine(` ${styled}`);
		});
		if (hasTitleOverflow) {
			const from = this.titleScroll + 1;
			const to = Math.min(titleAll.length, this.titleScroll + titleSlice.length);
			pushLine(this.fg("warning", ` ── 问题第 ${from}-${to} / ${titleAll.length} 行（PgUp/PgDn 翻看） ──`));
		}
		if (showPlaceholder) {
			pushLine(this.fg("muted", ` 提示：${replaceControlCharacters(this.placeholder)}`));
		}
		const editorRowStart = lines.length;
		lines.push(...editorLines);
		const editorRowEnd = lines.length;
		const hint = hasTitleOverflow
			? " Enter 确认  •  Shift+Enter 换行  •  PgUp/PgDn 翻看问题  •  Esc 取消"
			: " Enter 确认  •  Shift+Enter 换行  •  Esc 取消";
		pushLine(this.fg("muted", hint));
		pushLine(this.fg("border", "─".repeat(safeWidth)));

		this.lastLayout = { titleLines: titleAll.length, titleMaxRows: titleBudget, editorRowStart, editorRowEnd };
		return lines;
	}

	handleMouse(event) {
		if (!event) return undefined;
		if (typeof event.y === "number" && event.y >= this.lastLayout.editorRowStart && event.y < this.lastLayout.editorRowEnd) {
			return this.editor.handleMouse?.({ ...event, y: event.y - this.lastLayout.editorRowStart }) ?? { handled: true, render: false };
		}
		if (event.type === "wheel" && event.wheelDelta) {
			const maxScroll = Math.max(0, this.lastLayout.titleLines - this.lastLayout.titleMaxRows);
			if (maxScroll > 0) {
				const step = event.wheelDelta < 0 ? -2 : 2;
				const next = Math.max(0, Math.min(maxScroll, this.titleScroll + step));
				if (next !== this.titleScroll) {
					this.titleScroll = next;
					return { handled: true, render: true };
				}
			}
		}
		return { handled: true, render: false };
	}

	handleInput(data) {
		const kb = this.keybindings;
		if (kb?.matches?.(data, "tui.select.cancel") || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.dispose();
			this.done(undefined);
			return;
		}
		const maxScroll = Math.max(0, this.lastLayout.titleLines - this.lastLayout.titleMaxRows);
		if (maxScroll > 0 && (matchesKey(data, "pageUp") || kb?.matches?.(data, "tui.select.pageUp"))) {
			this.titleScroll = Math.max(0, this.titleScroll - Math.max(1, this.lastLayout.titleMaxRows - 1));
			return;
		}
		if (maxScroll > 0 && (matchesKey(data, "pageDown") || kb?.matches?.(data, "tui.select.pageDown"))) {
			this.titleScroll = Math.min(maxScroll, this.titleScroll + Math.max(1, this.lastLayout.titleMaxRows - 1));
			return;
		}
		this.editor.handleInput(data);
	}

	invalidate() {
		this.editor.invalidate?.();
	}

	dispose() {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
}

/** Run FerryInputDialog (multi-line auto-wrapping input) when ui.custom is available; fall back to native ui.input in mocks. */
export async function inputDialog(ui, title, placeholder, opts, fallbackInput) {
	if (opts?.signal?.aborted) return undefined;
	if (typeof ui?.custom !== "function") {
		return fallbackInput ? fallbackInput(title, placeholder, opts) : ui?.input?.(title, placeholder, opts);
	}
	return new Promise((resolve) => {
		let closeFn = null;
		let dialog = null;
		let settled = false;
		const finish = (val) => {
			if (settled) return;
			settled = true;
			opts?.signal?.removeEventListener("abort", onAbort);
			dialog?.dispose();
			resolve(val);
		};
		const onAbort = () => {
			if (closeFn) closeFn(undefined);
			else finish(undefined);
		};
		opts?.signal?.addEventListener("abort", onAbort, { once: true });
		ui.custom((tui, theme, keybindings, done) => {
			closeFn = done;
			dialog = new FerryInputDialog(title, placeholder, {
				tui,
				theme,
				keybindings,
				timeout: opts?.timeout,
				initialValue: opts?.initialValue,
				done: (val) => {
					done(val);
					finish(val);
				},
			});
			if (opts?.signal?.aborted) queueMicrotask(() => done(undefined));
			return dialog;
		}, { blocked: { kind: "question", message: String(title ?? "").slice(0, 200) } }).then(finish, () => finish(undefined));
	});
}

/** Patch ctx.ui.select and ctx.ui.input once per UI context so every Ferry dialog wraps cleanly and fits on screen. */
export function patchUISelect(ui) {
	if (!ui || typeof ui.select !== "function" || typeof ui.custom !== "function" || PATCHED.has(ui)) return ui;
	const origSelect = ui.select.bind(ui);
	ui.select = (title, options, opts) => selectDialog(ui, title, options, opts, origSelect);
	if (typeof ui.input === "function") {
		const origInput = ui.input.bind(ui);
		ui.input = (title, placeholder, opts) => inputDialog(ui, title, placeholder, opts, origInput);
	}
	PATCHED.add(ui);
	return ui;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class FerryProgressDialog {
	constructor(title, { tui, theme, keybindings, onCancel } = {}) {
		this.title = String(title ?? "正在同步...");
		this.current = 0;
		this.total = 0;
		this.detail = "";
		this.note = "";
		this.cancelling = false;
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.onCancel = onCancel;
		this.frame = 0;
		this.timer = setInterval(() => {
			this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
			this.tui?.requestRender?.();
		}, 120);
		this.timer.unref?.();
	}

	fg(color, text) {
		return this.theme?.fg ? this.theme.fg(color, text) : text;
	}

	bold(text) {
		return this.theme?.bold ? this.theme.bold(text) : text;
	}

	update(patch = {}) {
		if (patch.title !== undefined) this.title = String(patch.title);
		if (patch.current !== undefined) this.current = Number(patch.current) || 0;
		if (patch.total !== undefined) this.total = Number(patch.total) || 0;
		if (patch.detail !== undefined) this.detail = String(patch.detail);
		if (patch.note !== undefined) this.note = String(patch.note);
		this.tui?.requestRender?.();
	}

	render(width) {
		const safeWidth = Math.max(16, Math.floor(width));
		const fit = (raw) => {
			const clean = replaceControlCharacters(String(raw ?? ""));
			return visibleWidth(clean) > safeWidth ? truncateToWidth(clean, safeWidth, "…") : clean;
		};
		const lines = [fit(this.fg("border", "─".repeat(safeWidth)))];
		const spin = SPINNER_FRAMES[this.frame];
		lines.push(fit(` ${this.fg("accent", spin)} ${this.fg("accent", this.bold(this.title))}`));
		if (this.total > 0) {
			const pct = Math.max(0, Math.min(100, Math.round((this.current / this.total) * 100)));
			const barWidth = Math.max(10, Math.min(24, safeWidth - 28));
			const filled = Math.round((pct / 100) * barWidth);
			const bar = `[${"█".repeat(filled)}${"░".repeat(barWidth - filled)}] ${String(pct).padStart(3, " ")}%`;
			const right = this.detail ? `  ·  ${this.detail}` : "";
			lines.push(fit(` ${this.fg("text", bar + right)}`));
		} else if (this.detail) {
			lines.push(fit(` ${this.fg("text", this.detail)}`));
		}
		if (this.note) {
			lines.push(fit(` ${this.fg("muted", this.note)}`));
		}
		lines.push(fit(` ${this.fg("muted", this.cancelling ? "正在取消..." : "Esc 取消")}`));
		lines.push(fit(this.fg("border", "─".repeat(safeWidth))));
		return lines;
	}

	handleMouse() {
		// Absorb mouse clicks/wheel during sync so SGR sequences never leak into the command line.
		return { handled: true, render: false };
	}

	handleInput(data) {
		const kb = this.keybindings;
		if (kb?.matches?.(data, "tui.select.cancel") || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (!this.cancelling) {
				this.cancelling = true;
				this.onCancel?.();
				this.tui?.requestRender?.();
			}
		}
		// Absorb all other input while progress overlay is active.
	}

	invalidate() {}

	dispose() {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
}

/** Run async `work({ update, signal })` behind a viewport-fitted progress overlay that blocks stray mouse/key input. */
export async function runWithProgress(ui, title, work, { signal } = {}) {
	const ac = new AbortController();
	const onExtAbort = () => ac.abort(signal?.reason ?? new Error("已取消同步"));
	if (signal?.aborted) onExtAbort();
	else signal?.addEventListener("abort", onExtAbort, { once: true });

	if (typeof ui?.custom !== "function") {
		try {
			return await work({ update: () => {}, signal: ac.signal });
		} finally {
			signal?.removeEventListener("abort", onExtAbort);
		}
	}

	let dialog = null;
	let closeOverlay = null;
	let finished = false;
	const pendingPatches = [];
	const update = (patch) => {
		if (dialog) dialog.update(patch);
		else pendingPatches.push(patch);
	};

	const overlayPromise = ui.custom((tui, theme, keybindings, done) => {
		closeOverlay = () => {
			dialog?.dispose();
			done(undefined);
		};
		dialog = new FerryProgressDialog(title, {
			tui,
			theme,
			keybindings,
			onCancel: () => ac.abort(new Error("已取消同步")),
		});
		for (const p of pendingPatches.splice(0)) dialog.update(p);
		if (finished) queueMicrotask(() => closeOverlay?.());
		return dialog;
	}).catch(() => {});

	try {
		return await work({ update, signal: ac.signal });
	} finally {
		finished = true;
		signal?.removeEventListener("abort", onExtAbort);
		dialog?.dispose();
		closeOverlay?.();
		await overlayPromise;
	}
}

export function createDialogs() {
	return (pi) => {
		pi.on("session_start", (_e, ctx) => {
			if (ctx?.hasUI && ctx.ui) patchUISelect(ctx.ui);
		});
	};
}

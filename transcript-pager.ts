/**
 * transcript-pager — keyboard paging for omp's inline TUI.
 *
 * Fork of davidxifeng/omp-pageup, ported to the omp 19.2 reactive extension
 * API. The original plugin imported legacy pi-tui components
 * (`components/text`, `components/markdown`, `chat/transcript-browser`) that
 * omp 19.2 no longer bundles. This version renders a plain rows view through
 * `ctx.ui.custom`, so it only depends on surfaces that omp 19.2 does bundle.
 *
 * Pressing PageUp/PageDown (or Ctrl+Up/Ctrl+Down) while the composer is focused
 * and the draft is empty opens a fullscreen pager over the current session
 * transcript. The pager follows the transcript tail and includes the in-flight
 * assistant message.
 *
 * Keys inside the viewer:
 *   PgUp/PgDn / Ctrl+Up/Ctrl+Down   page up/down
 *   Up/Down                          scroll one line
 *   Shift+Up/Shift+Down              scroll 5 lines
 *   g / G                            top / bottom (bottom follows new output)
 *   ctrl+o                           show/hide tool-call arguments
 *   mouse wheel                      scroll
 *   Esc / ctrl+c                     close, return to the editor
 */
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/** The subset of an in-flight assistant message this viewer renders. */
interface PartialAssistantMessage {
	id?: string;
	role?: string;
	content?: unknown;
}

interface MessageLike {
	role?: string;
	content?: unknown;
	toolName?: string;
}

interface EntryLike {
	id?: string;
	type?: string;
	message?: MessageLike;
}

interface PagerTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

interface PagerUi {
	requestRender(): void;
	size(): { readonly columns: number; readonly rows: number };
}

/** The rows view contract used by `ctx.ui.custom`. */
interface RowsView {
	render(width: number): readonly string[];
	handleInput(data: string): void;
	dispose(): void;
}

/** Keys that open the viewer while the editor is empty. */
const OPEN_KEYS: Record<string, true> = {
	pageUp: true,
	pageDown: true,
	"ctrl+up": true,
	"ctrl+down": true,
};
/** Transcript tail poll interval while the viewer is open. */
const POLL_MS = 400;

function keyEvent(data: string) {
	return decodeKey(data, { kitty: false, backspaceIsCtrl: false });
}

function isMessageEntry(entry: unknown): entry is EntryLike & { message: MessageLike } {
	const value = entry as EntryLike | null;
	return value?.type === "message" && value.message !== undefined;
}

function transcriptMessages(ctx: ExtensionContext): MessageLike[] {
	const branch = ctx.sessionManager.getBranch() as unknown[];
	return branch.filter(isMessageEntry).map(entry => entry.message);
}

function safeString(value: unknown): string {
	if (value === undefined || value === null) return "";
	try {
		const text = JSON.stringify(value);
		return text === undefined ? String(value) : text;
	} catch {
		return String(value);
	}
}

function contentText(content: unknown, expanded: boolean): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) {
		if (content && typeof content === "object") {
			const object = content as Record<string, unknown>;
			if (typeof object.text === "string") return object.text;
		}
		return safeString(content);
	}
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === "string") {
			parts.push(block);
			continue;
		}
		if (!block || typeof block !== "object") continue;
		const value = block as Record<string, unknown>;
		switch (value.type) {
			case "text":
				if (typeof value.text === "string") parts.push(value.text);
				break;
			case "thinking":
				if (typeof value.thinking === "string") parts.push(`[thinking] ${value.thinking}`);
				break;
			case "image":
				parts.push("[image]");
				break;
			case "toolCall": {
				const name = typeof value.name === "string" ? value.name : "tool";
				parts.push(expanded ? `[tool] ${name} ${safeString(value.arguments)}` : `[tool] ${name}`);
				break;
			}
			case "toolResult": {
				const text = contentText(value.content, expanded);
				parts.push(expanded ? `[result] ${text}` : text || "[result]");
				break;
			}
			default:
				if (typeof value.text === "string") parts.push(value.text);
				break;
		}
	}
	return parts.filter(part => part !== "").join("\n");
}

function labelFor(message: MessageLike): { label: string; color: string } {
	switch (message.role) {
		case "user":
			return { label: "You", color: "accent" };
		case "assistant":
			return { label: "Assistant", color: "accent" };
		case "toolResult":
		case "tool":
			return {
				label: message.toolName ? `Tool · ${message.toolName}` : "Tool",
				color: "muted",
			};
		default:
			return {
				label: message.role ? message.role[0]!.toUpperCase() + message.role.slice(1) : "Message",
				color: "muted",
			};
	}
}

class Pager implements RowsView {
	readonly #ui: PagerUi;
	readonly #ctx: ExtensionContext;
	readonly #theme: PagerTheme;
	readonly #done: () => void;
	readonly #getLive: () => PartialAssistantMessage | undefined;
	readonly #timer: NodeJS.Timeout;
	#offset = 0;
	#follow = true;
	#expanded = false;
	#lastWidth = 80;
	#disposed = false;

	constructor(params: {
		ui: PagerUi;
		ctx: ExtensionContext;
		theme: PagerTheme;
		done: () => void;
		getLive: () => PartialAssistantMessage | undefined;
	}) {
		this.#ui = params.ui;
		this.#ctx = params.ctx;
		this.#theme = params.theme;
		this.#done = params.done;
		this.#getLive = params.getLive;
		this.#timer = setInterval(() => {
			if (!this.#disposed) this.#ui.requestRender();
		}, POLL_MS);
	}

	#bodyHeight(): number {
		const rows = this.#ui.size().rows;
		return Math.max(1, (Number.isFinite(rows) ? rows : 24) - 2);
	}

	#maxOffset(): number {
		return Math.max(0, this.#content(this.#lastWidth).length - this.#bodyHeight());
	}

	#renderMessage(message: MessageLike, width: number): string[] {
		const { label, color } = labelFor(message);
		const body = contentText(message.content, this.#expanded);
		const lines = [this.#theme.bold(this.#theme.fg(color, label))];
		if (body !== "") {
			for (const line of wrap(body, width)) lines.push(`  ${line}`);
		}
		lines.push("");
		return lines;
	}

	#content(width: number): string[] {
		this.#lastWidth = Math.max(1, width);
		const lines: string[] = [];
		for (const message of transcriptMessages(this.#ctx)) {
			lines.push(...this.#renderMessage(message, this.#lastWidth));
		}
		const live = this.#getLive();
		if (live && !this.#ctx.isIdle()) {
			lines.push(...this.#renderMessage(live as MessageLike, this.#lastWidth));
		}
		if (lines.length === 0) lines.push(this.#theme.fg("dim", "No messages yet."));
		return lines;
	}

	render(width: number): readonly string[] {
		const columns = Math.max(1, Math.floor(width));
		const bodyHeight = this.#bodyHeight();
		const content = this.#content(columns);
		const maxOffset = Math.max(0, content.length - bodyHeight);
		if (this.#follow) this.#offset = maxOffset;
		else this.#offset = Math.min(this.#offset, maxOffset);
		if (this.#offset < 0) this.#offset = 0;
		const body = content.slice(this.#offset, this.#offset + bodyHeight);
		while (body.length < bodyHeight) body.push("");
		const live = this.#getLive();
		const streaming = live !== undefined && !this.#ctx.isIdle();
		const header = wrap(
			`${this.#theme.bold(this.#theme.fg("accent", "Session Transcript"))} ${this.#theme.fg(
				"dim",
				`· ${content.length === 0 ? 0 : transcriptMessages(this.#ctx).length} messages${streaming ? " · streaming" : ""}`,
			)}`,
			columns,
		)[0] ?? "";
		const footer = wrap(
			this.#theme.fg(
				"dim",
				"PgUp/PgDn:page  ↑/↓:line  g/G:top/bottom  ctrl+o:tools  wheel:scroll  Esc:close",
			),
			columns,
		)[0] ?? "";
		return [header, ...body, footer];
	}

	#shift(delta: number): void {
		const maxOffset = this.#maxOffset();
		if (this.#follow) this.#offset = maxOffset;
		this.#follow = false;
		this.#offset = Math.min(maxOffset, Math.max(0, this.#offset + delta));
		if (this.#offset === maxOffset) this.#follow = true;
		this.#ui.requestRender();
	}

	handleInput(data: string): void {
		// Mouse wheel (SGR): button 64 is up, 65 is down.
		if (data.startsWith("\x1b[<")) {
			const match = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(data);
			if (match) {
				const button = Number(match[1]);
				if ((button & 64) === 64 && (button & 3) === 0) this.#shift(-3);
				else if ((button & 64) === 64 && (button & 3) === 1) this.#shift(3);
			}
			return;
		}
		const key = keyEvent(data);
		if (!key) return;
		switch (key.id) {
			case "escape":
			case "ctrl+c":
				this.#done();
				return;
			case "pageUp":
			case "ctrl+up":
				this.#shift(-this.#bodyHeight());
				return;
			case "pageDown":
			case "ctrl+down":
				this.#shift(this.#bodyHeight());
				return;
			case "up":
				this.#shift(-1);
				return;
			case "down":
				this.#shift(1);
				return;
			case "shift+up":
				this.#shift(-5);
				return;
			case "shift+down":
				this.#shift(5);
				return;
			case "home":
				this.#follow = false;
				this.#offset = 0;
				this.#ui.requestRender();
				return;
			case "end":
				this.#follow = true;
				this.#ui.requestRender();
				return;
			case "ctrl+o":
				this.#expanded = !this.#expanded;
				this.#ui.requestRender();
				return;
			case "g":
				this.#follow = false;
				this.#offset = 0;
				this.#ui.requestRender();
				return;
			case "shift+g":
				this.#follow = true;
				this.#ui.requestRender();
				return;
			default:
				return;
		}
	}

	dispose(): void {
		this.#disposed = true;
		clearInterval(this.#timer);
	}
}

export default function (pi: ExtensionAPI) {
	let ctx: ExtensionContext | undefined;
	let viewerOpen = false;
	let closeViewer: (() => void) | undefined;
	let unsubInput: (() => void) | undefined;
	let sessionEpoch = 0;
	let viewerId = 0;
	// In-flight assistant message captured from streaming events; the session
	// branch only gains it once the message completes, so the viewer renders
	// this snapshot as a live tail while the agent is generating.
	let liveAssistant: PartialAssistantMessage | undefined;

	function openViewer(activeCtx: ExtensionContext): void {
		if (viewerOpen || activeCtx.mode !== "tui") return;
		viewerOpen = true;
		const activeEpoch = sessionEpoch;
		const activeViewerId = ++viewerId;
		let settled = false;
		const close = (): void => {
			if (settled) return;
			settled = true;
			closeViewer = undefined;
			done();
		};
		let done: () => void = () => {};
		let promise: Promise<void>;
		try {
			promise = activeCtx.ui.custom<void>(
				(ui, theme, _keybindings, finish) => {
					done = () => finish(undefined);
					closeViewer = close;
					return new Pager({
						ui,
						ctx: activeCtx,
						theme,
						done: close,
						getLive: () => liveAssistant,
					});
				},
				{ overlay: true, fullscreen: true },
			);
		} catch (error: unknown) {
			viewerOpen = false;
			closeViewer = undefined;
			const message = error instanceof Error ? error.message : String(error);
			try {
				activeCtx.ui.notify(`transcript-pager: ${message}`, "error");
			} catch {
				// Non-UI mode — nothing to notify into.
			}
			return;
		}
		void promise
			.catch((error: unknown) => {
				if (activeEpoch !== sessionEpoch) return;
				const message = error instanceof Error ? error.message : String(error);
				try {
					activeCtx.ui.notify(`transcript-pager: ${message}`, "error");
				} catch {
					// Non-UI mode — nothing to notify into.
				}
			})
			.finally(() => {
				if (activeViewerId !== viewerId) return;
				viewerOpen = false;
				closeViewer = undefined;
			});
	}

	function handleComposerKey(key: { id: string }, sessionCtx: ExtensionContext): boolean {
		if (viewerOpen || !OPEN_KEYS[key.id]) return false;
		let editorText = "";
		try {
			editorText = sessionCtx.ui.getEditorText() ?? "";
		} catch {
			return false;
		}
		// With editor content, autocomplete / slash list / editor scrolling own these keys.
		if (editorText !== "") return false;
		openViewer(sessionCtx);
		return viewerOpen;
	}

	function bindComposer(sessionCtx: ExtensionContext): void {
		unsubInput?.();
		unsubInput = undefined;
		if (sessionCtx.mode !== "tui") return;
		const composer = sessionCtx.ui.composer;
		if (!composer) return;
		try {
			unsubInput = composer.addKeyHandler(key => handleComposerKey(key, sessionCtx));
		} catch {
			unsubInput = undefined;
		}
	}

	pi.on("message_start", event => {
		const message = (event as { message?: PartialAssistantMessage }).message;
		if (message?.role === "assistant") liveAssistant = message;
	});

	pi.on("message_update", event => {
		const message = (event as { message?: PartialAssistantMessage }).message;
		if (message?.role === "assistant") liveAssistant = message;
	});

	pi.on("message_end", event => {
		const ended = (event as { message?: PartialAssistantMessage }).message;
		if (!liveAssistant) return;
		// Clear only the matching stream; interleaved subagent turns must not
		// drop an unrelated live block. A missing id clears conservatively.
		if (!ended?.id || !liveAssistant.id || ended.id === liveAssistant.id) {
			liveAssistant = undefined;
		}
	});

	pi.on("session_start", (_event, sessionCtx) => {
		sessionEpoch++;
		ctx = sessionCtx;
		liveAssistant = undefined;
		bindComposer(sessionCtx);
	});

	pi.on("session_switch", (_event, sessionCtx) => {
		sessionEpoch++;
		closeViewer?.();
		closeViewer = undefined;
		viewerOpen = false;
		// The composer hook belongs to the old session; move it to the new one
		// and close a viewer left open across the switch.
		ctx = sessionCtx;
		liveAssistant = undefined;
		bindComposer(sessionCtx);
	});

	pi.on("session_shutdown", () => {
		sessionEpoch++;
		ctx = undefined;
		liveAssistant = undefined;
		closeViewer?.();
		closeViewer = undefined;
		viewerOpen = false;
		unsubInput?.();
		unsubInput = undefined;
	});

	pi.registerCommand("transcript", {
		description: "Browse the session transcript (PgUp/PgDn, Esc to close)",
		handler: async (_args, commandCtx) => {
			ctx = commandCtx;
			openViewer(commandCtx);
		},
	});
}

/**
 * transcript-pager — keyboard paging for omp's inline TUI.
 *
 * Pressing PageUp/PageDown (or Ctrl+Up/Ctrl+Down, for terminals that consume
 * PgUp/PgDn for native scrollback, e.g. iTerm2/Terminal.app) with an empty
 * editor opens a fullscreen scrollable browser over the CURRENT session's
 * transcript. It reuses the exact component stack omp's agent hub uses for
 * subagent transcripts (TranscriptBrowser + ChatTranscriptBuilder), so
 * rendering matches the hub viewer.
 *
 * Keys inside the viewer:
 *   PgUp/PgDn / Ctrl+Up/Ctrl+Down   page up/down
 *   Up/Down                          scroll one line
 *   Shift+Up/Shift+Down              scroll 5 lines
 *   g / G                            top / bottom (follow tail at bottom)
 *   ctrl+o                           expand/collapse tool output
 *   mouse wheel                      scroll
 *   Esc / ctrl+c                     close, return to editor
 *
 * Safety (why each guard exists):
 * - The raw-input listener runs BEFORE the focused component (tui.ts input
 *   dispatch), so it must never steal keys a surface already owns:
 *   * yields whenever ANY app overlay is open (model selector, hub, ask
 *     dialogs, plan review, session info — all live on the overlay stack);
 *   * yields whenever the editor has text, which covers autocomplete,
 *     the slash-command list, path completion, and multi-line editor paging
 *     (tui.editor.pageUp/pageDown);
 *   * only ever consumes the four trigger keys listed above, and only while
 *     the viewer is closed. While the viewer is open the raw listener is
 *     transparent — the focused viewer component owns all input.
 * - omp clears extension terminal-input listeners on session switch
 *     (prepareSessionSwitch) and on shutdown; we re-register on every
 *     `session_start` and close a still-open viewer on `session_switch`.
 * - Non-interactive modes (print/RPC/JSON): ui methods are stubs; every
 *     registration is guarded so the extension is inert there.
 *
 * Install: ~/.omp/agent/extensions/transcript-pager.ts
 */
import {
	matchesKey,
	routeSgrMouseInput,
	setThemeInstance,
	theme,
	type Component,
	type Theme,
	type TUI,
} from "@oh-my-pi/pi-tui";
import { Text } from "@oh-my-pi/pi-tui/components/text";
import { Markdown } from "@oh-my-pi/pi-tui/components/markdown";
import { getMarkdownTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { ChatTranscriptBuilder } from "@oh-my-pi/pi-tui/chat/chat-transcript-builder";
import {
	TranscriptBrowser,
	type TranscriptBrowserFrame,
	type TranscriptBrowserRenderContext,
} from "@oh-my-pi/pi-tui/chat/transcript-browser";
import type { SessionMessageEntryLike } from "@oh-my-pi/pi-tui/chat/transcript-entry";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/** The subset of a streaming assistant message this viewer renders. */
interface PartialAssistantMessage {
	id?: string;
	role?: string;
	content?: Array<{ type?: string; thinking?: string; text?: string; name?: string }>;
}

/** Keys that open the viewer while the editor is empty. */
const OPEN_KEYS = ["pageUp", "pageDown", "ctrl+up", "ctrl+down"] as const;
/** Transcript tail poll interval while the viewer is open. */
const POLL_MS = 400;
const PROBE_WIDGET_KEY = "__transcript_pager_probe";

function isMessageEntry(entry: unknown): entry is SessionMessageEntryLike {
	return (entry as { type?: string } | null)?.type === "message";
}

function transcriptMessages(ctx: ExtensionContext): SessionMessageEntryLike[] {
	return (ctx.sessionManager.getBranch() as unknown[]).filter(isMessageEntry);
}

class PagerScreen implements Component {
	readonly #tui: TUI;
	readonly #ctx: ExtensionContext;
	readonly #done: () => void;
	readonly #builder: ChatTranscriptBuilder;
	readonly #browser: TranscriptBrowser;
	readonly #timer: Timer;
	#entries: SessionMessageEntryLike[] = [];
	#expanded = false;
	#disposed = false;
	readonly #getLive: () => PartialAssistantMessage | undefined;
	#liveId: string | undefined;
	#liveThinking: Text | undefined;
	#liveMarkdown: Markdown | undefined;
	#liveTools: string[] = [];
	#liveHasText = false;
	#liveSig = "";

	constructor(params: {
		tui: TUI;
		ctx: ExtensionContext;
		done: () => void;
		getLive: () => PartialAssistantMessage | undefined;
	}) {
		this.#tui = params.tui;
		this.#ctx = params.ctx;
		this.#done = params.done;
		this.#getLive = params.getLive;
		this.#builder = new ChatTranscriptBuilder({
			ui: params.tui,
			cwd: params.ctx.cwd,
			requestRender: params.tui.requestRender.bind(params.tui),
		});
		this.#browser = new TranscriptBrowser({
			getHeight: () => this.#tui.terminal?.rows || process.stdout.rows || 40,
			frame: context => this.#frame(context),
			followBottom: true,
		});
		this.#poll(true);
		this.#timer = params.ctx.setInterval(() => this.#poll(false), POLL_MS);
	}

	/** Sync the rendered entry list with the live session branch. */
	#poll(initial: boolean): void {
		if (this.#disposed) return;
		const liveChanged = this.#syncLive();
		const fresh = transcriptMessages(this.#ctx);
		const samePrefix = this.#entries.every((entry, index) => fresh[index]?.id === entry.id);
		if (initial || !samePrefix) {
			this.#entries = fresh;
			this.#builder.rebuild(fresh);
		} else if (fresh.length > this.#entries.length) {
			this.#builder.append(fresh.slice(this.#entries.length));
			this.#entries = fresh;
		} else if (!liveChanged) {
			return;
		}
		this.#tui.requestRender();
	}

	/**
	 * Track the in-flight assistant message (streaming thinking/text/toolCalls)
	 * that has not been persisted into the session branch yet. Returns true when
	 * the rendered live block changed.
	 */
	#syncLive(): boolean {
		let live = this.#getLive();
		// Streaming updates are delivered asynchronously; a trailing update can
		// re-arm the live block after message_end. The agent being idle is the
		// authoritative signal that nothing is in flight anymore.
		if (live && this.#ctx.isIdle()) live = undefined;
		const id = live ? String(live.id ?? "live") : undefined;
		if (!live) {
			if (this.#liveId === undefined) return false;
			this.#liveId = undefined;
			this.#liveThinking = undefined;
			this.#liveMarkdown = undefined;
			this.#liveTools = [];
			this.#liveHasText = false;
			this.#liveSig = "";
			return true;
		}
		let thinking = "";
		let text = "";
		const tools: string[] = [];
		for (const item of live.content ?? []) {
			if (item.type === "thinking" && item.thinking) thinking += item.thinking;
			else if (item.type === "text" && item.text) text += item.text;
			else if (item.type === "toolCall" && item.name) tools.push(item.name);
		}
		let changed = false;
		if (id !== this.#liveId) {
			this.#liveId = id;
			this.#liveThinking = new Text("", 1, 0);
			// MarkdownTheme is a required constructor arg; getMarkdownTheme() reads
			// the injected live theme in this module graph.
			this.#liveMarkdown = new Markdown("", 1, 0, getMarkdownTheme());
			this.#liveTools = [];
			this.#liveHasText = false;
			this.#liveSig = "";
			changed = true; // header gains the streaming badge even before content arrives
		}
		const signature = JSON.stringify([thinking, text, tools]);
		if (signature === this.#liveSig) return changed;
		this.#liveSig = signature;
		this.#liveThinking!.setText(thinking ? theme.fg("dim", thinking) : "");
		if (text) {
			this.#liveMarkdown!.setText(text);
			this.#liveHasText = true;
		} else {
			this.#liveHasText = false;
		}
		this.#liveTools = tools;
		return true;
	}

	handleInput(data: string): void {
		// Mouse wheel (SGR) scrolls, mirroring the hub transcript viewer.
		if (data.startsWith("\x1b[<")) {
			routeSgrMouseInput(data, event => {
				if (event.wheel !== null) this.#browser.scroll(event.wheel * 3);
				this.#tui.requestRender();
				return true;
			});
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.#done();
			return;
		}
		if (matchesKey(data, "ctrl+o")) {
			this.#expanded = !this.#expanded;
			this.#builder.setExpanded(this.#expanded);
			this.#tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+up") || matchesKey(data, "ctrl+down")) {
			this.#browser.handleScrollKey(matchesKey(data, "ctrl+up") ? "\x1b[5~" : "\x1b[6~");
			this.#tui.requestRender();
			return;
		}
		// pageUp/pageDown, up/down, home/end, shift+up/shift+down.
		if (this.#browser.handleScrollKey(data)) {
			this.#tui.requestRender();
			return;
		}
		if (matchesKey(data, "j")) this.#browser.scroll(1);
		else if (matchesKey(data, "k")) this.#browser.scroll(-1);
		else if (data === "g") this.#browser.scrollToTop();
		else if (data === "G") this.#browser.scrollToBottom();
		else return; // ignore everything else — nothing below the overlay is reachable anyway
		this.#tui.requestRender();
	}

	render(width: number): readonly string[] {
		return this.#browser.render(width);
	}

	dispose(): void {
		this.#disposed = true;
		clearInterval(this.#timer);
		this.#builder.dispose();
	}

	#frame(context: TranscriptBrowserRenderContext): TranscriptBrowserFrame {
		const { contentWidth } = context;
		// theme is a live binding injected via setThemeInstance before open; optional
		// chaining keeps a failed injection from crashing the render loop.
		const fg = theme?.fg.bind(theme) ?? ((_: string, text: string) => text);
		const dim = (text: string) => fg("dim", text);
		const streaming = this.#liveId !== undefined;
		const header = [
			`${fg("accent", "Session Transcript")}${dim(` ${theme?.sep?.dot ?? "·"} ${this.#entries.length} messages${streaming ? ` ${theme?.sep?.dot ?? "·"} streaming` : ""}`)}`,
		];
		const historyLines = this.#builder.isEmpty ? [] : this.#builder.container.render(contentWidth);
		const liveLines: string[] = [];
		if (this.#liveThinking) liveLines.push(...this.#liveThinking.render(contentWidth));
		if (this.#liveHasText && this.#liveMarkdown) {
			liveLines.push(...this.#liveMarkdown.render(contentWidth));
		}
		for (const name of this.#liveTools) liveLines.push(fg("muted", `⚙ ${name}`));
		const body =
			historyLines.length > 0 || liveLines.length > 0
				? [...historyLines, ...liveLines]
				: [dim("No messages yet.")];
		const footer = [
			dim("PgUp/PgDn:page  ↑/↓:line  g/G:top/bottom  ctrl+o:expand  wheel:scroll  Esc:close"),
		];
		return { header, body: { lines: body }, footer };
	}
}

export default function (pi: ExtensionAPI) {
	let ctx: ExtensionContext | undefined;
	let tui: TUI | undefined;
	let viewerOpen = false;
	let closeViewer: (() => void) | undefined;
	let unsubInput: (() => void) | undefined;
	let sessionEpoch = 0;
	let viewerId = 0;
	// In-flight assistant message captured from streaming events; the session
	// branch only gains it once the message completes, so the viewer renders
	// this snapshot as a live tail while the agent is generating.
	let liveAssistant: PartialAssistantMessage | undefined;

	/**
	 * Extension imports resolve through omp's compat loader into a module graph
	 * separate from the app bundle, so `theme` singletons there start
	 * uninitialized. Inject the app's live Theme instance into every reachable
	 * copy: the canonical-resolved one, plus the on-disk copy the chat/*
	 * components link against (re-resolved through the loader's own onResolve
	 * hook). Harmless when both are the same instance.
	 */
	async function syncTheme(): Promise<void> {
		let appTheme: Theme | undefined;
		try {
			appTheme = ctx?.ui.theme as Theme | undefined;
		} catch {
			return; // non-UI mode
		}
		if (!appTheme) return;
		try {
			setThemeInstance(appTheme);
		} catch {
			// fall through to the disk-graph copies below
		}
		// The compat loader keys modules by absolute path plus a `?mtime=<tag>`
		// cache-bust suffix, so the same theme.ts file can exist under several
		// keys; chat/* components may be bound to any of them. Inject the live
		// theme into every plausible key: the loader-hook-resolved path and the
		// argv-derived install path, each with and without this file's own tag.
		const specifiers = new Set<string>();
		try {
			specifiers.add(Bun.resolveSync("@oh-my-pi/pi-tui/theme/theme", import.meta.dir));
		} catch {
			// resolution is best-effort
		}
		try {
			if (process.argv[1] && process.platform !== "win32") {
				const { realpath } = await import("node:fs/promises");
				const cliReal = await realpath(process.argv[1]);
				const rootMarker = "/node_modules/";
				const cut = cliReal.lastIndexOf(rootMarker);
				if (cut >= 0) {
					const nodeModulesRoot = cliReal.slice(0, cut + rootMarker.length - 1);
					specifiers.add(`${nodeModulesRoot}/@oh-my-pi/pi-tui/src/theme/theme.ts`);
				}
			}
		} catch {
			// best-effort
		}
		const tag = /[?&]mtime=(\d+)/.exec(import.meta.url)?.[1];
		const withTag = tag ? [...specifiers].map(specifier => `${specifier}?mtime=${tag}`) : [];
		for (const specifier of [...specifiers, ...withTag]) {
			try {
				const mod = (await import(specifier)) as { setThemeInstance: (instance: Theme) => void };
				mod.setThemeInstance(appTheme);
			} catch {
				// try the next key
			}
		}
	}

	/** Capture the live TUI synchronously via an invisible, instantly removed widget. */
	function probeTui(ui: ExtensionContext["ui"]): void {
		try {
			ui.setWidget(PROBE_WIDGET_KEY, instance => {
				tui = instance as TUI;
				return { render: () => [] as string[] };
			});
			ui.setWidget(PROBE_WIDGET_KEY, undefined);
		} catch {
			// Non-interactive or pre-TUI context: stay inert.
		}
	}

	function openViewer(): void {
		if (viewerOpen || !ctx || !ctx.hasUI) return;
		viewerOpen = true; // set synchronously so a key repeat cannot double-open
		const activeCtx = ctx;
		const activeEpoch = sessionEpoch;
		const activeViewerId = ++viewerId;
		void syncTheme()
			.catch(() => undefined)
			.then(() => {
				if (activeEpoch !== sessionEpoch || activeCtx !== ctx) {
					if (activeViewerId === viewerId) viewerOpen = false;
					return;
				}
				const promise = activeCtx.ui.custom(
					(instance, _theme, _keybindings, done) => {
						tui = instance;
						// done expects an explicit result; expose it as a no-arg close.
						closeViewer = () => done(undefined);
						return new PagerScreen({
							tui: instance,
							ctx: activeCtx,
							done: () => done(undefined),
							getLive: () => liveAssistant,
						});
					},
					{
						overlay: true,
						overlayOptions: {
							anchor: "bottom-center",
							width: "100%",
							maxHeight: "100%",
							margin: 0,
							fullscreen: true,
						},
					},
				);
					void promise
						.catch((error: unknown) => {
							try {
								const message = error instanceof Error ? error.message : String(error);
								ctx?.ui.notify(`transcript-pager: ${message}`, "error");
							} catch {
								// Non-UI mode — nothing to notify into.
							}
						})
						.finally(() => {
							if (activeViewerId !== viewerId) return;
							viewerOpen = false;
							closeViewer = undefined;
						});
			})
			.catch((error: unknown) => {
				if (activeViewerId !== viewerId) return;
				viewerOpen = false;
				closeViewer = undefined;
				const message = error instanceof Error ? error.message : String(error);
				activeCtx.ui.notify(`transcript-pager: ${message}`, "error");
			});
	}

	function handleRawInput(data: string): { consume: boolean } | undefined {
		if (viewerOpen) return undefined; // focused viewer component owns all input
		if (!OPEN_KEYS.some(key => matchesKey(data, key))) return undefined;
		if (!ctx) return undefined;
		// Any open app surface (selectors, dialogs, hub, plan review, session
		// info) keeps its own pageUp/pageDown semantics — never steal them.
		if (tui && tui.overlayStack.length > 0) return undefined;
		let editorText = "";
		try {
			editorText = ctx.ui.getEditorText() ?? "";
		} catch {
			return undefined;
		}
		// With editor content, autocomplete / slash list / editor scrolling own these keys.
		if (editorText !== "") return undefined;
		openViewer();
		return { consume: true };
	}

	pi.on("message_start", event => {
		if ((event.message as PartialAssistantMessage | undefined)?.role === "assistant") {
			liveAssistant = event.message as PartialAssistantMessage;
		}
	});

	pi.on("message_update", event => {
		if ((event.message as PartialAssistantMessage | undefined)?.role === "assistant") {
			liveAssistant = event.message as PartialAssistantMessage;
		}
	});

	pi.on("message_end", event => {
		const ended = event.message as PartialAssistantMessage | undefined;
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
		syncTheme();
		probeTui(sessionCtx.ui);
		unsubInput?.();
		try {
			unsubInput = sessionCtx.ui.onTerminalInput(handleRawInput);
		} catch {
			unsubInput = undefined;
		}
	});

	pi.on("session_switch", (_event, sessionCtx) => {
		sessionEpoch++;
		closeViewer?.();
		closeViewer = undefined;
		viewerOpen = false;
		// Host cleared our input listener during the switch; rebind to the new
		// session and close a viewer left open across it.
		ctx = sessionCtx;
		liveAssistant = undefined;
		void syncTheme();
		unsubInput?.();
		try {
			unsubInput = sessionCtx.ui.onTerminalInput(handleRawInput);
		} catch {
			unsubInput = undefined;
		}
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
			probeTui(commandCtx.ui);
			if (tui && tui.overlayStack.length > 0) {
				commandCtx.ui.notify("transcript-pager: close the active dialog first", "warning");
				return;
			}
			await syncTheme();
			openViewer();
		},
	});
}

# omp-pageup

PageUp / PageDown transcript paging for [omp](https://github.com/can1357/oh-my-pi)'s inline TUI — including content that is **still streaming**.

omp's inline TUI prints the transcript to the terminal's native scrollback, so once output grows past one screen the only way back is mouse scrolling. This extension adds the keyboard path: a fullscreen, scrollable transcript browser over the current session that you can summon at any time — even while the model is still thinking.

## Keys

| Where | Key | Action |
|---|---|---|
| Empty composer | `PgUp` / `PgDn` | Open the transcript browser |
| Empty composer | `Ctrl+↑` / `Ctrl+↓` | Same (for terminals that consume PgUp/PgDn, e.g. iTerm2 / Terminal.app) |
| In browser | `PgUp` / `PgDn`, `Ctrl+↑/↓` | Page up / down |
| In browser | `↑` / `↓`, `Shift+↑/↓` | Scroll 1 / 5 lines |
| In browser | `g` / `G` | Jump to top / bottom (bottom follows new output) |
| In browser | `ctrl+o` | Toggle hidden reasoning and tool details |
| In browser | mouse wheel | Scroll |
| In browser | `Esc` / `ctrl+c` | Close and return to the editor |
| Anywhere | `/transcript` | Open the browser via slash command |

While the browser is open the agent keeps working: the in-flight assistant message (thinking, text, tool calls) is rendered live at the tail, and the view follows it unless you have scrolled up.

## Install

This fork targets omp 19.2's reactive extension API. The upstream 1.0
extension imports legacy `@oh-my-pi/pi-tui/components/*` and `chat/*` modules
that omp 19.2 no longer bundles, so it fails at load time on 19.2.x.

### Local link (maintained fork)

Put this checkout at `~/omp-pageup` (clone or copy), then:

```
omp plugin link ~/omp-pageup
```

`omp plugin link` symlinks the checkout into `~/.omp/plugins/node_modules`, so
edits in `~/omp-pageup` are picked up on the next omp start. Restart omp after
linking or changing the plugin.

### Manual

Copy `transcript-pager.ts` into `~/.omp/agent/extensions/` and restart omp.
This is a one-off copy that `omp plugin link` does not track; recopy it after
edits. The linked install above is preferred for maintenance.

## Requirements

- omp ≥ 19.2 (tested on 19.2.1).
- omp-specific: imports `@oh-my-pi/*` host modules, so it does not run on
  upstream pi or Claude Code (the marketplace catalog format is
  Claude-compatible, the code is not).

## Notes

- The trigger runs in the composer's key handler, only while the composer has focus and the draft is empty. Selectors, dialogs, autocomplete, and multi-line editor paging keep their own `PageUp`/`PageDown` semantics.
- Hidden reasoning and tool output are collapsed by default; `ctrl+o` expands them.
- OMP 19.2 does not expose terminal scrollback to extensions, so this opens a full-screen reader rather than moving the inline transcript itself.
- In terminals whose native scrollback eats PgUp/PgDn (iTerm2, Terminal.app), try `Ctrl+↑` / `Ctrl+↓` instead.
- Nothing is written to the transcript while browsing; closing restores focus to the editor exactly as you left it.

## License

[MIT](./LICENSE)

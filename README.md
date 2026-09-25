# omp-pageup

PageUp / PageDown transcript paging for [omp](https://github.com/can1357/oh-my-pi)'s inline TUI — including content that is **still streaming**.

omp's inline TUI prints the transcript to the terminal's native scrollback, so once output grows past one screen the only way back is mouse scrolling. This extension adds the keyboard path: a fullscreen, scrollable transcript browser over the current session that you can summon at any time — even while the model is still thinking.

## Keys

| Where | Key | Action |
|---|---|---|
| Empty editor | `PgUp` / `PgDn` | Open the transcript browser |
| Empty editor | `Ctrl+↑` / `Ctrl+↓` | Same (for terminals that consume PgUp/PgDn, e.g. iTerm2 / Terminal.app) |
| In browser | `PgUp` / `PgDn`, `Ctrl+↑/↓` | Page up / down |
| In browser | `↑` / `↓`, `Shift+↑/↓` | Scroll 1 / 5 lines |
| In browser | `g` / `G` | Jump to top / bottom (bottom follows new output) |
| In browser | `ctrl+o` | Expand / collapse tool output |
| In browser | mouse wheel | Scroll |
| In browser | `Esc` / `ctrl+c` | Close and return to the editor |
| Anywhere | `/transcript` | Open the browser via slash command |

While the browser is open the agent keeps working: the in-flight assistant message (thinking, text, tool calls) is rendered live at the tail, and the view follows it unless you have scrolled up.

## Install

### From this marketplace (inside omp)

```
/marketplace add davidxifeng/omp-pageup
/marketplace install omp-pageup@omp-pageup
```

### Non-interactive CLI

```
omp plugin marketplace add davidxifeng/omp-pageup
omp plugin install omp-pageup@omp-pageup
```

Updates: `omp plugin upgrade` (or `/marketplace upgrade`).

Restart omp after installing or upgrading so it loads the extension module.

### Manual

Copy `transcript-pager.ts` into `~/.omp/agent/extensions/` and restart omp. No dependencies to install — all imports resolve against the running omp host.

## Requirements

- omp ≥ 18.3 (tested on 18.3.1).
- omp-specific: imports `@oh-my-pi/*` host modules, so it does not run on upstream pi or Claude Code (the marketplace catalog format is Claude-compatible, the code is not).

## Notes

- The paging keys are only claimed when the editor is empty and no dialog / menu / overlay is open, so autocomplete, select lists, and dialogs keep their own `PageUp`/`PageDown` semantics.
- In terminals whose native scrollback eats PgUp/PgDn (iTerm2, Terminal.app), try `Ctrl+↑` / `Ctrl+↓` instead.
- Nothing is written to the transcript while browsing; closing restores focus to the editor exactly as you left it.

## License

[MIT](./LICENSE)

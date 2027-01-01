# pi-tgk

Live charts, web pages, SVGs and images inside your [pi](https://pi.dev) terminal, drawn by [Terminal Graphics Kit](https://tgk.dev).

![A bar and line chart in the pi transcript](https://raw.githubusercontent.com/SkepticMystic/pi-tgk/main/docs/inline.png)

Views sit in the transcript under the message that made them. Open one full screen and it becomes interactive: hover for tooltips, click, scroll, and type.

![The same chart full screen, with a tooltip](https://raw.githubusercontent.com/SkepticMystic/pi-tgk/main/docs/fullscreen.png)

## Install

```bash
pi install npm:pi-tgk
```

The first time a view is shown, pi-tgk downloads the tgk renderer from its GitHub release (about 90 MB, 225 MB unpacked) and checks it against a pinned SHA-256. If a compatible `tg` is already on your `PATH`, it uses that instead.

## Use it

Ask for what you want to see:

- _"Benchmark the three parsers and chart the results."_
- _"Show me localhost:5173 while you fix the header spacing."_
- _"Draw the request flow as an SVG."_
- _"Chart `runs/latest/metrics.jsonl` and keep it live."_

Or show something yourself:

| Command                     | What it does                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `/tgk report.html`          | Shows a file: a page, an image, or an [ECharts](https://echarts.apache.org) option in `.json` or `.js` |
| `/tgk localhost:3000`       | Shows a web page                                                                                       |
| `/tgk shot.png --height 20` | Shows anything at a height you choose, in rows                                                         |
| `/tgk open`                 | Picks a view to open full screen                                                                       |
| `/tgk close`                | Picks a view to stop and remove from the transcript                                                    |
| `/tgk status`               | Checks the terminal and the renderer, downloading it if needed                                         |
| `/tgk stop`                 | Freezes every view and stops the renderer                                                              |

A view of a local file shows it again when it changes. That goes for images, SVGs and HTML pages, but not for other files a page loads. If several views show the same file, only the newest follows it, and a view you stop no longer does.

Views slow down while they're scrolled off the screen, and catch up when you return. In regular mode they keep their speed, because pi can't tell when you scroll back.

**To open a view full screen**, click it, or press `Ctrl+Alt+G` for the latest one. Clicking works in pi's fullscreen mode; in regular mode, use the shortcut or `/tgk open`. `Esc` returns.

In pi's regular mode, Ghostty and kitty report the mouse to the pixel, which helps on dense charts. Elsewhere it's to the nearest cell.

A page's dialogs and dropdown menus open in the bottom line. Click an answer there, or use the keys it names.

On pages, `Ctrl+C` copies the selected text (on macOS it returns, like `Esc`), `Ctrl+R` reloads, `Alt+←` and `Alt+→` go through history, and `Ctrl+-`, `Ctrl++` and `Ctrl+0` zoom. Ghostty and some other terminals keep those zoom keys for their own font size; use the `−` and `+` buttons in the toolbar there. `↗ browser` opens the page in your own browser, or copies its address over SSH.

## What the model gets

| Tool         | Purpose                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------------------- |
| `tgk_show`   | Show a `chart`, `url`, `html`, `svg` or `image`                                                                |
| `tgk_update` | Merge a chart option, append points, replace HTML, an SVG or an image, navigate or reload a page, or just look |
| `tgk_close`  | Remove a view, or stop it and keep its last picture                                                            |

The model can also write a chart straight into a reply, as an `echarts` code block holding the option. A `tgk` block takes the same JSON as `tgk_show`. These are drawn where live views work and nothing needs your approval; otherwise you see the block as written. Open them with the shortcut or `/tgk open`: pi doesn't pass on clicks inside a reply.

Errors from the chart or page come back in the result. Later ones, and those from blocks in a reply, reach the model with its next turn, in a message you don't see. They never start a turn by themselves. With `look: true` the model also gets a PNG, so it can check its own work. A bundled skill, `tgk-visualize`, has charting advice that loads only when it's needed.

## Requirements

- **pi** 1.12 or later. Older versions haven't been tested.
- **macOS** 15 or later on Apple silicon, or **Linux** on x86-64 with glibc 2.39 or later. On anything else, [build `tg` from source](https://github.com/terminal-graphics/tgk#building-from-source) and set `tgPath`.
- On Linux, some system libraries that desktops usually have and servers don't. On Debian and Ubuntu: `sudo apt install libatomic1 libdrm2 libpipewire-0.3-0t64 libpulse0 libvulkan1`.
- **A terminal that draws Kitty graphics with Unicode placeholders**: Ghostty, kitty, iTerm2, Rex, cmux or Herdr.

Ghostty and kitty are tested with pi-tgk, on Linux. The others are [supported by tgk itself](https://github.com/terminal-graphics/tgk/blob/main/docs/compatibility.md); reports are welcome.

**Other terminals** get a still picture if pi can show images there, and otherwise just the model's text.

**SSH** works, with frames sent as PNGs at whatever rate the connection allows.

**tmux** needs `set -g allow-passthrough all` and 24-bit color. Versions without `all` can use `on`, but then lose pictures drawn while pi's window is hidden.

## Settings

Optional, in `~/.pi/agent/tgk.json`. Run `/reload` after editing.

| Setting       | Default        |                                                                                                         |
| ------------- | -------------- | ------------------------------------------------------------------------------------------------------- |
| `tgPath`      | `""`           | Your own `tg` binary: an absolute path, or one starting with `~/`                                       |
| `install`     | `"auto"`       | `"never"` turns off the download                                                                        |
| `graphics`    | `"auto"`       | `"on"` to try an unrecognized terminal, `"off"` for still pictures                                      |
| `transport`   | `"auto"`       | `"shm"` (shared memory, local only) or `"png"`                                                          |
| `liveViews`   | `6`            | How many views run at once. Older ones keep their last picture                                          |
| `idleMinutes` | `2`            | When a view freezes after leaving the screen. Web pages and live feeds don't                            |
| `motion`      | `true`         | `false` stops charts from animating                                                                     |
| `background`  | `""`           | Terminal background as `#rrggbb`, if detection is wrong                                                 |
| `confirm`     | `"remote"`     | Ask before the model shows a URL on another machine. `"always"` asks for every view, `"never"` for none |
| `shortcut`    | `"ctrl+alt+g"` | Opens the latest view. `""` turns it off                                                                |

There are no project settings, because `tgPath` names a program to run.

A mistake never loosens `install` or `confirm`: an invalid value counts as `"never"` for `install` and `"always"` for `confirm`, and a file that can't be read counts as both.

## Privacy and security

- Pages run in tgk's own browser engine (Ladybird), with a temporary profile and none of your browser's cookies or logins.
- **Pages and HTML can run JavaScript and use the network**, including `localhost`, and the model chooses what to show. pi-tgk asks before showing a URL on another machine, and refuses when nobody can answer, as in `pi -p`. It doesn't ask about HTML the model writes, which can also reach the network, unless you set `confirm` to `"always"`.
- Text from pages is stripped of control characters before it reaches your terminal. A page can set your clipboard only while you have it open full screen.
- Pictures of your views are kept in `~/.pi/agent/tgk/posters` so that resumed sessions can show them. They're deleted after about 30 days.
- pi-tgk has no telemetry. Its only request of its own is the renderer download. Renderer versions unused for 14 days are deleted after an update.

## Troubleshooting

Start with `/tgk status`.

- **"no live views"**: the line says why. For a terminal that isn't recognized, try `"graphics": "on"`.
- **Blank boxes**: the terminal accepted the graphics but doesn't draw placeholders. Set `"graphics": "off"`.
- **"exited before completing startup"**: on Linux, a [system library](#requirements) is probably missing.
- **The download fails**: allow `github.com` and `release-assets.githubusercontent.com`, or install tgk yourself.
- **"click to load"**: the view is from an earlier session. Opening it runs it again. Changes made with `tgk_update` aren't replayed, so a view goes back to what it first showed.

## Clicks, for other extensions

pi-tgk passes on what you do in a full-screen view, and does nothing with it itself. An extension can listen:

```ts
pi.events.on("tgk:action", ({ view, kind, title, data }) => {
  // A click on a chart: { type: "click", component, series, seriesIndex, name, index, value }
});
```

Charts report clicks by themselves. A page reports whatever it likes, as JSON in a console message:

```js
console.info("tgk:action " + JSON.stringify({ picked: "b" }));
```

Any page can send these while it's full screen, so treat `data` as untrusted: don't act on it without asking, and don't pass it to the model as if you had typed it.

## Development

```bash
pnpm install
pnpm run check       # format, lint, types and tests
pi -e ./src/index.ts # try it
```

`pnpm run check` uses a stand-in for `tg`, so it needs neither the renderer nor a graphics terminal. `pnpm run e2e` tries the real things: it drives pi in Ghostty, kitty and other terminals, in Docker on Linux. [e2e/README.md](https://github.com/SkepticMystic/pi-tgk/blob/main/e2e/README.md) says how to run and write those tests.

To move to a new tgk release, change the version and both digests in `src/install.ts`.

## Credits

[Terminal Graphics Kit](https://github.com/terminal-graphics/tgk) does the rendering. The design follows its official [Claude Code plugin](https://github.com/terminal-graphics/tgk-claude). pi-tgk is a community project and isn't affiliated with either tgk or pi.

[MIT](LICENSE)

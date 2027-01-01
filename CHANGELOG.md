# Changelog

## [0.1.5] - 2027-01-01

- Images, SVGs and local pages show their file again when it changes. If several views show the same file, only the newest follows it.
- The model can replace HTML, an SVG or an image in place, instead of adding another view for each draft. If the new one can't be shown, the old one comes back.
- The model can look at a view without changing it.
- The model hears of errors that come after its answer, such as one in a tooltip or after an edit, and of charts in its replies that couldn't be drawn. It hears of them with its next turn, so they never start one.
- Other extensions can listen for clicks on a full-screen chart, and for what a page reports. Nothing in pi-tgk uses them yet.
- Fixed: pi's question before showing a page was hidden behind a full-screen view but still got the keys, so typing in a page could approve another one. It now waits until you leave full screen, and the bottom line says so.
- Fixed: a view that the model stopped while it was full screen kept its picture from before that.
- Fixed: a `tgk` block that names a file became another view each time the file changed, even after you had closed it.
- Fixed: changing a chart that never stops moving still took 8 seconds while it was out of sight.
- Fixed: questions from other extensions were hidden behind a full-screen view but still got the keys. The view now closes when one appears, and keys pressed in the first second don't answer it.
- Fixed: when the terminal couldn't keep up, pictures piled up in shared memory, and pi could hang. The next one now waits until the terminal has read the one before. Closing the window no longer leaves any behind, either.
- Fixed: in tmux, full-screen charts had no tooltips until you clicked.
- Fixed: the color of an HTML document's `body` covered only its text instead of the whole view.
- Fixed: two quick zoom presses could count as one.
- Fixed: without the browser engine, `/tgk status` said that images still work. They don't.
- The README lists the system libraries that the renderer needs on Linux.
- The first picture of a session comes sooner: the renderer starts while the model is still writing its call.
- In pi's regular mode, moving the mouse over a full-screen view no longer makes pi draw the whole transcript for every movement.
- On Linux, the renderer gives memory back after views freeze instead of holding on to it.
- Views out of sight freeze after 2 minutes instead of 10, because a live chart takes about 130 MB. Set `idleMinutes` to change that.

## [0.1.4] - 2026-12-31

- The model gets its answer as soon as a view is up. It used to wait for a chart's entry animation to end, and 8 seconds for any page that keeps moving, which it then took to be still loading. Errors that come later show on the card, but no longer reach the model unless it asked to `look`.
- Views can be closed: the model has a `tgk_close` tool, and you have `/tgk close`. A closed view stops, and only its title line stays in the transcript. The model can also stop a view and keep its last picture.

## [0.1.3] - 2026-12-31

- The model can put charts and other views inside a reply, with an `echarts` or `tgk` code block.
- Page dialogs and dropdown menus can be answered with the mouse in full-screen views.
- A chart no longer freezes while it's on the screen. `idleMinutes` now counts from when a view was last visible or used.
- In pi's fullscreen mode, views slow down while they're scrolled out of sight.
- The error count on a card follows a page that reloads itself.
- Checking a chart for functions written as text no longer hangs on one with a very long run of spaces.
- In narrow windows, `✕ close` stays in the toolbar and `↗ browser` makes way.
- The message from `↗ browser` goes away with the next key or click.
- `↗ browser` copies the page's address when no browser could be opened, instead of saying that one was.
- `↗ browser` works on WSL when pi runs in a directory with a very long path.

## [0.1.2] - 2026-12-31

- In Ghostty on Linux, full-screen pages point to the `−` and `+` buttons for zooming, because Ghostty keeps `Ctrl+-` and `Ctrl++` for its font size.

## [0.1.1] - 2026-12-31

- `Ctrl+C` copies the selected text on a full-screen page instead of closing it. Press `Esc` to close. On macOS, `Ctrl+C` still closes it.
- Cards say how many errors a chart or page has reported.
- The mouse is followed to the pixel in full-screen views, in pi's regular mode in Ghostty and kitty.
- Full-screen images say how far they were scaled down, and cards offer to expand an image only if it was.
- The `tgk-visualize` skill explains how to save charts and pages as PNG files, and no longer advises against WebGL.

## [0.1.0] - 2026-12-31

First version.

- `tgk_show` and `tgk_update` tools for live charts, web pages, HTML, SVGs and images in the transcript.
- Full-screen views with mouse and keyboard, and a button that opens a page in your own browser.
- Asks before the model shows a page from another machine, unless you set `confirm` to `"never"`.
- `/tgk` to show files and pages at the height you choose, open views, and check the renderer.
- Pictures come back when a session is resumed.
- Still pictures where the terminal can't show live ones.
- Settings for the terminal, live views, chart animation, approval and the shortcut.
- The tgk 0.2.0 renderer downloads on first use, checked against a pinned SHA-256.

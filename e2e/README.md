# End-to-end tests

These tests use pi-tgk as a user would. Each one starts a terminal with pi in it, types and clicks, and looks at the screen.

**Real:** pi, the tgk renderer with its browser engine, the terminals (Ghostty, kitty, WezTerm, xterm), tmux, SSH, the keyboard and the mouse.

**Not real:**

- The model. It's a small local server that says what the test tells it to (`model.ts`).
- The screen and the GPU. Terminals draw on a virtual display, in software.

**Not covered:** iTerm2, Rex, cmux and Herdr, and everything on macOS. Try those by hand.

## Run them

You need Docker, on Linux on x86-64. The first run builds an image, which takes a few minutes.

```bash
pnpm run e2e                              # everything
pnpm run e2e transcript                   # one file
pnpm run e2e transcript -t "a chart"      # tests in it whose name contains this
E2E_UBUNTU=26.04 pnpm run e2e transcript  # Ubuntu 26.04 instead of 24.04
```

| Variable      | Default             |                                                       |
| ------------- | ------------------- | ----------------------------------------------------- |
| `E2E_UBUNTU`  | `24.04`             | `24.04` or `26.04`. Each has its own Ghostty version  |
| `E2E_WORKERS` | a third of the CPUs | How many test files run at once                       |
| `E2E_RESULTS` | `e2e/results`       | Where results go. Use another folder for a second run |
| `E2E_IMAGE`   |                     | An image that is already built, so that none is built |

CI runs everything on both versions, for each pull request and each push to `main`.

## When a test fails

Each terminal of a failed test leaves a folder in `e2e/results`. In CI, download the artifact `e2e-results-24.04` or `e2e-results-26.04`.

- `screen.png`: the screen when the test failed. Look at this first.
- `text.txt`: the same as text, from kitty and tmux only.
- `model.json`: everything pi sent to the model.
- `pi.err`: what pi wrote to stderr.
- `terminal.log`: what the terminal itself wrote. Look here if pi didn't start.

The folder is emptied at the start of the next run.

## Write one

Give each thing a strong color of its own, and wait for that color. This works in every terminal, and a new font or theme doesn't break it.

```ts
import { bars, RED, test } from "./driver.ts";

test("a closed chart leaves the screen", async ({ launch }) => {
  const pi = await launch({ terminal: "ghostty" });
  await pi.ask("chart it", { tools: [["tgk_show", { chart: bars(RED, [50, 100]) }]] });
  await pi.sees(RED);
  await pi.enter("/tgk close");
  await pi.gone(RED);
});
```

- `ask` sends a prompt. The turns after it are the model's answers, one for each request pi makes.
- `sees` returns where the color is, so you can click it: `await pi.click(await pi.sees(RED))`.
- `answered` waits until pi has finished. Do that before you click something in the transcript, which moves until then.
- `reads` waits for text, in kitty and tmux only. Ghostty can't be read.
- `pi.model.result()` is what the model got from its last tool calls.
- `site` serves pages on this machine. The name `remote.test` leads to the same server, but pi-tgk treats it as another machine.
- Wait for what you expect, not for a time. Sleep only to show that nothing happens.
- Don't compare whole screenshots.

`driver.ts` has the rest, with the colors. `steps.ts` has steps that many tests share, such as calling tools. `page.ts` has pages that tell the test what was clicked and typed, and the buttons around a page that is full screen. Tests that need no terminal are in `modes.e2e.ts`.

**Known bugs** get a test named `known bug: …`, with the cause in a comment. It does everything as usual, and expects only the last step to go wrong, with its own message:

```ts
await assert.rejects(pi.sees(CYAN, { timeout: 3000 }), /Waited 3s for #00e0ff/);
```

Such a test fails once the bug is fixed. Then expect the right behavior, and drop `known bug:` from the name. Don't use `test.fails`: it also passes when something else breaks, such as the terminal.

## Move to newer versions

- **Ghostty, kitty and WezTerm**: change the version and the SHA-256 in `Dockerfile`. Ghostty has one package for each Ubuntu.
- **tgk**: change `src/install.ts`, as for a release. The image downloads what that file names.
- **pi**: update the dev dependencies. The tests use the pi in `node_modules`.

Then run everything on both versions of Ubuntu.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { describe } from "vite-plus/test";
import {
  bars,
  BLUE,
  type Box,
  GREEN,
  type Options,
  RED,
  type Session,
  test,
  until,
  YELLOW,
} from "./driver.ts";
import { openPage, page } from "./page.ts";
import { Shot } from "./shot.ts";
import { call, enlarged, saved, shownView, solid } from "./steps.ts";

const exec = promisify(execFile);

/** Has the model show a chart of one bar, and waits for its answer. */
async function showBar(pi: Session, more: object = {}): Promise<Box> {
  await pi.ask("chart it", { tools: [["tgk_show", { chart: bars(RED, [100]), ...more }]] });
  return pi.sees(RED);
}

/** Opens the latest view full screen with the shortcut. */
async function enlarge(pi: Session, color: string, inline: Box): Promise<Box> {
  await pi.key("ctrl+alt+g");
  return enlarged(pi, color, inline);
}

const settings = (pi: Session, config: object) =>
  writeFile(join(pi.agent, "tgk.json"), JSON.stringify(config));

/** A process and everything it started. */
async function family(...ids: number[]): Promise<number[]> {
  const { stdout } = await exec("ps", ["-eo", "pid=,ppid="]);
  const all = stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]);
  const found = new Set(ids);
  // Parents come before their children here, unless the numbers have wrapped around.
  for (const [id, parent] of all) if (found.has(parent)) found.add(id);
  return [...found];
}

async function ended(ids: number[]): Promise<void> {
  await until("the processes to end", () =>
    ids.every((id) => {
      try {
        process.kill(id, 0);
        return false;
      } catch {
        return true;
      }
    }),
  );
}

// ── tmux ───────────────────────────────────────────────────────────────────────────────────

test("tmux has to let graphics through, and /tgk status says how", async ({ launch }) => {
  const pi = await launch({
    terminal: "kitty",
    via: "tmux",
    tmux: "set -g allow-passthrough off",
  });
  await pi.enter("/tgk status");
  await pi.reads("tmux blocks graphics; run: tmux set -g allow-passthrough all");
  await pi.ask("chart it", { tools: [["tgk_show", { chart: bars(RED, [100]) }]] });
  await pi.reads("Done.");
  assert.match(pi.model.result()!.text, /This terminal can't show live views/);
  assert.equal((await pi.shot()).box(RED), undefined);

  await pi.tmux("set", "-g", "allow-passthrough", "on");
  await pi.enter("/reload");
  await pi.sees(RED);
  await pi.enter("/tgk status");
  await pi.reads(/tmux loses pictures sent while its window is\s+hidden/);
});

test("a chart that changed while tmux showed another window is up to date on return", async ({
  launch,
}) => {
  const pi = await launch({ terminal: "ghostty", via: "tmux" });
  const feed = join(pi.work, "data.ndjson");
  const line = (color: string) => `${JSON.stringify({ series: [{ itemStyle: { color } }] })}\n`;
  await writeFile(feed, line(RED));
  await showBar(pi, { feed: "data.ndjson" });
  const view = await shownView(pi);
  await pi.tmux("new-window", "sleep 1000");
  await pi.gone(RED);
  await appendFile(feed, line(GREEN));
  // The renderer saves a picture a moment after it has sent it, so by then tmux has it.
  await until("the chart to change", async () => {
    const name = (await saved(pi, view)).find((file) => file.endsWith(".png"));
    if (name === undefined) return false;
    return (await Shot.from(await readFile(join(pi.agent, "tgk/posters", name)))).box(GREEN);
  });
  await pi.tmux("last-window");
  // What comes first counts: a later frame could make up for one that was lost.
  const first = await pi.until("the chart", (shot) =>
    shot.box(RED) ? "the old chart" : shot.box(GREEN) && "the new chart",
  );
  assert.equal(first, "the new chart");
});

// ── SSH ────────────────────────────────────────────────────────────────────────────────────

test("over SSH, ↗ browser copies the address to the user's own clipboard", async ({
  launch,
  site,
}) => {
  const bin = await mkdtemp(join(tmpdir(), "bin-"));
  const opened = join(bin, "opened");
  await writeFile(join(bin, "xdg-open"), `#!/bin/sh\necho "$1" >${opened}\n`, { mode: 0o755 });
  const { url } = await site({ "/": page("") });
  const pi = await launch({
    terminal: "kitty",
    via: "ssh",
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  const view = await openPage(pi, url);
  await view.toolbar("↗ browser");
  await pi.reads("Copied the address to open in your browser");
  await until("the address on the clipboard", async () => (await pi.clipboard()) === `${url}/`);
  await assert.rejects(exec("cat", [opened]), "a browser was opened on the server");
});

// ── Terminals without live views ───────────────────────────────────────────────────────────

test("xterm gets the chart's title and no stray characters", async ({ launch }) => {
  // In regular mode the mouse selects text, which is the only way to read xterm.
  const pi = await launch({ terminal: "xterm", mode: "regular" });
  await pi.ask("chart it", {
    tools: [["tgk_show", { title: "Bars", chart: bars(RED, [100]) }]],
  });
  let text = "";
  await until(
    () => `only the title in: ${text}`,
    async () => {
      const { left, top, width, y } = (await pi.shot()).box("#ffffff")!;
      // From below the title bar to the middle of the window.
      await pi.drag({ x: left + 6, y: top + 30 }, { x: left + width - 10, y });
      text = await pi.clipboard();
      return /^\s*chart it\s+◆ Chart · Bars\s+Done\.\s+─/.test(text);
    },
  );
  assert.match(pi.model.result()!.text, /This terminal can't show live views/);
});

test("an unknown terminal says so when asked for a view, until the settings tell it to try", async ({
  launch,
}) => {
  // kitty in disguise, so that the test can read it and the pictures work.
  const pi = await launch({
    terminal: "kitty",
    env: { TERM: "xterm-256color", KITTY_WINDOW_ID: "" },
  });
  await pi.ask("chart it", { tools: [["tgk_show", { chart: bars(RED, [100]) }]] });
  await pi.reads("Done.");
  await pi.enter("/tgk open");
  await pi.reads(/Can't show live views here: unrecognized terminal, not known to draw/);
  assert.equal((await pi.shot()).box(RED), undefined);
  await settings(pi, { graphics: "on" });
  await pi.enter("/reload");
  await pi.sees(RED);
});

describe.for<{ name: string; options: Options }>([
  { name: "WezTerm", options: { terminal: "wezterm" } },
  {
    name: "kitty with live views turned off",
    options: { terminal: "kitty", config: { graphics: "off" } },
  },
])("$name", ({ options }) => {
  test("gets a still picture, which follows the model's changes", async ({ launch }) => {
    const pi = await launch(options);
    await showBar(pi);
    await pi.ask("make it green", {
      tools: [
        [
          "tgk_update",
          { view: await shownView(pi), option: { series: [{ itemStyle: { color: GREEN } }] } },
        ],
      ],
    });
    await pi.sees(GREEN);
    await pi.gone(RED);
  });
});

test('"transport": "png" works in a local terminal', async ({ launch }) => {
  const pi = await launch({ terminal: "kitty", config: { transport: "png" } });
  await pi.enter("/tgk status");
  await pi.reads('live views over inline PNG (set by "transport")');
  await showBar(pi);
});

// ── Sizes ──────────────────────────────────────────────────────────────────────────────────

describe.for<Options>([
  { terminal: "ghostty", mode: "fullscreen" },
  { terminal: "ghostty", mode: "regular" },
  { terminal: "kitty", mode: "fullscreen" },
  { terminal: "kitty", mode: "regular" },
])("$terminal, $mode mode", (options) => {
  test("a page fits the window and gets clicks where they are, at any window and font size", async ({
    launch,
  }) => {
    const pi = await launch(options);
    const html = solid(
      RED,
      `<button style="position: fixed; right: 0; bottom: 0; width: 40px; height: 40px; border: 0; background: ${YELLOW}"
         onclick="document.documentElement.style.background = window.clicked ? '${BLUE}' : '${GREEN}'; clicked = true"></button>`,
    );
    await pi.ask("show it", { tools: [["tgk_show", { html }]] });
    const wide = await pi.sees(RED);
    await pi.resize(900, 700);
    // Until it's drawn again for the new width, it's only cut off, without the button in its corner.
    await pi.sees(YELLOW);
    const narrow = await pi.sees(RED);
    assert.ok(narrow.width > wide.width - 400, `${narrow.width} of the window's 900 pixels`);
    assert.ok(narrow.height < wide.height * 0.85, `${narrow.height} of ${wide.height} pixels`);

    await pi.key("ctrl+alt+g");
    const full = await pi.until("a page that fills the window", (shot) => {
      const box = shot.box(RED);
      return box !== undefined && box.height > 600 && box;
    });
    await pi.resize(1100, 800);
    const before = await fills(pi, RED, (box) => box.height > full.height + 50);
    await pi.click(await pi.sees(YELLOW));
    await pi.sees(GREEN);

    const larger = options.terminal === "kitty" ? "ctrl+shift+equal" : "ctrl+equal";
    await pi.key(larger, larger, larger, larger);
    // The toolbar has grown.
    await fills(pi, GREEN, (box) => box.top > before.top + 3);
    await pi.click(await pi.sees(YELLOW));
    await pi.sees(BLUE);
  });
});

/** Waits until a page fills the window. */
async function fills(pi: Session, color: string, check: (box: Box) => boolean): Promise<Box> {
  return pi.until("a page that fills the window", (shot) => {
    const box = shot.box(color);
    return box !== undefined && box.width > 1050 && check(box) && box;
  });
}

// ── Quitting ───────────────────────────────────────────────────────────────────────────────

describe.for<{ how: string; terminal: Options["terminal"]; quit: (pi: Session) => Promise<void> }>([
  { how: "/quit", terminal: "ghostty", quit: (pi) => pi.enter("/quit") },
  { how: "Ctrl+D", terminal: "kitty", quit: (pi) => pi.key("ctrl+d") },
  { how: "Ctrl+C twice", terminal: "ghostty", quit: (pi) => pi.key("ctrl+c", "ctrl+c") },
])("$how in $terminal", ({ terminal, quit }) => {
  test("ends the renderer, and the shell shows the chart in the transcript", async ({ launch }) => {
    const pi = await launch({ terminal, shell: true });
    await showBar(pi);
    const running = await family(...(await pi.renderers()));
    assert.ok(running.length > 1);
    await quit(pi);
    assert.equal(await pi.ended(), 0);
    await ended(running);
    await pi.sees(RED);
  });
});

test.for<[string, Options]>([
  ["the terminal", {}],
  ["SSH", { via: "ssh" }],
  ["tmux", { via: "tmux" }],
])(
  "quitting while a page moves leaves nothing behind at the prompt in %s",
  async ([, setup], { launch }) => {
    const pi = await launch({ ...setup, terminal: "kitty", shell: true });
    const script = `const { style } = document.documentElement;
      const draw = (count) => {
        style.background = count % 2 === 0 ? "${RED}" : "#ff2044";
        requestAnimationFrame(() => draw(count + 1));
      };
      draw(0);`;
    await call(pi, ["tgk_show", { html: solid(RED, `<script>${script}</script>`), height: 6 }]);
    await pi.sees(RED);
    assert.equal(await pi.quit(), 0);
    // Terminals answer pi's questions, and an answer that comes too late is typed into the shell.
    await sleep(500);
    const prompt = (await pi.text()).trimEnd().split("\n").at(-1)!;
    assert.match(prompt, /^\$\s*$/);
  },
);

test("when pi is terminated with a view full screen, the shell gets its mouse back", async ({
  launch,
}) => {
  const pi = await launch({ terminal: "kitty", mode: "regular", shell: true });
  const box = await enlarge(pi, RED, await showBar(pi));
  const [renderer] = await pi.renderers();
  const running = await family(renderer!);
  const { stdout: parent } = await exec("ps", ["-o", "ppid=", "-p", String(renderer)]);
  process.kill(Number(parent), "SIGTERM");
  await pi.ended();
  await ended(running);
  // What the terminal reports about the mouse would be shown as text.
  await pi.enter("cat -v");
  await pi.click(box);
  await pi.move({ x: box.x + 50, y: box.y });
  await pi.enter("the end");
  assert.doesNotMatch(await pi.reads(/the end\s+the end/), /\^\[/);
});

// ── When something else ends ───────────────────────────────────────────────────────────────

test("after the renderer is killed, pictures stay, and opening a view starts it again as it was", async ({
  launch,
}) => {
  const pi = await launch({ terminal: "kitty" });
  const inline = await showBar(pi);
  await pi.ask("make it green", {
    tools: [
      [
        "tgk_update",
        { view: await shownView(pi), option: { series: [{ itemStyle: { color: GREEN } }] } },
      ],
    ],
  });
  await until("the update to end", () => pi.model.requests.length === 4);
  await pi.sees(GREEN);

  const first = await pi.renderers();
  process.kill(first[0]!, "SIGKILL");
  await pi.sees(GREEN);
  await enlarge(pi, GREEN, inline);
  const second = await pi.renderers();
  assert.notDeepEqual(second, first);

  process.kill(second[0]!, "SIGKILL");
  await pi.reads("The tgk renderer was terminated (SIGKILL)");
  await pi.key("Escape");
  await pi.until("the transcript", (shot) => shot.box(GREEN)?.height === inline.height);
  await enlarge(pi, GREEN, inline);
});

test("when the renderer is killed while a page loads, the model hears about it", async ({
  launch,
  site,
}) => {
  const { url, visits } = await site({ "/": () => {} });
  const pi = await launch({ terminal: "ghostty" });
  await pi.ask("show it", { tools: [["tgk_show", { url }]] });
  await until("the page to be asked for", () => visits.length > 0);
  process.kill((await pi.renderers())[0]!, "SIGKILL");
  const result = await until("the model to hear", () => pi.model.result());
  assert.match(result.text, /The tgk renderer was terminated \(SIGKILL\)/);
});

test("when a page's browser is killed, its card says so, others run on, and opening it runs it again", async ({
  launch,
  site,
}) => {
  const beating = (color: string, name: string) =>
    solid(color, `<script>setInterval(() => fetch("/${name}-beat"), 100)</script>`);
  const beats = { first: 0, second: 0 };
  const { url } = await site({
    "/first": beating(RED, "first"),
    "/second": beating(GREEN, "second"),
    "/first-beat": (_url, response) => {
      beats.first += 1;
      response.end();
    },
    "/second-beat": (_url, response) => {
      beats.second += 1;
      response.end();
    },
  });
  const beatsOn = async (name: keyof typeof beats) => {
    const from = beats[name];
    await until(`the ${name} page to run`, () => beats[name] > from + 3);
  };
  const pi = await launch({ terminal: "kitty" });
  // The renderer keeps one browser ready, which the first page gets.
  await pi.enter("/tgk status");
  const [renderer] = await until("the renderer", async () => {
    const found = await pi.renderers();
    return found.length > 0 && found;
  });
  const browser = await until("a browser", async () =>
    exec("pgrep", ["-P", String(renderer), "-f", "tgk-ladybird-host"]).then(
      ({ stdout }) => Number(stdout.split("\n")[0]),
      () => undefined,
    ),
  );
  const show = (name: string) =>
    pi.ask("show it", { tools: [["tgk_show", { url: `${url}/${name}`, height: 8 }]] });
  await show("first");
  const inline = await pi.sees(RED);
  await show("second");
  await pi.sees(GREEN);
  await beatsOn("first");

  process.kill(browser, "SIGKILL");
  await pi.reads("✗ Page");
  await beatsOn("second");
  assert.deepEqual(await pi.renderers(), [renderer]);

  await pi.enter("/tgk open");
  await pi.reads("Open full screen");
  // The most recently used comes first.
  await pi.key("Down", "Return");
  await enlarged(pi, RED, inline);
  await beatsOn("first");
});

test("Esc stops waiting for the renderer's download, and the next try joins it", async ({
  launch,
}) => {
  // Stands between pi and GitHub, and lets nothing through until it hangs up.
  const calls: Array<{ address: string; hangUp: () => void }> = [];
  const proxy = createServer().on("connect", ({ url }, socket) => {
    calls.push({ address: url!, hangUp: () => socket.destroy() });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  try {
    const pi = await launch({
      terminal: "kitty",
      env: { HTTPS_PROXY: address, NODE_USE_ENV_PROXY: "1" },
    });
    await rm(join(pi.agent, "tgk/releases"));
    await mkdir(join(pi.agent, "tgk/releases"));
    const show = () => pi.ask("chart it", { tools: [["tgk_show", { chart: bars(RED, [100]) }]] });
    await show();
    await pi.reads("downloading tgk…");
    await until("the download", () => calls.length > 0);
    await pi.key("Escape");
    await pi.reads("Cancelled.");

    await show();
    await pi.reads("loading…");
    calls[0]!.hangUp();
    await until("the model to hear", () => pi.model.requests.length === 3);
    assert.match(pi.model.result()!.text, /Couldn't download https:\/\/github\.com\//);
    assert.deepEqual(
      calls.map(({ address }) => address),
      ["github.com:443"],
    );
  } finally {
    for (const { hangUp } of calls) hangUp();
    proxy.close();
  }
});

// ── Settings ───────────────────────────────────────────────────────────────────────────────

test("the shortcut can be changed or turned off, and /reload applies that", async ({ launch }) => {
  const pi = await launch({
    terminal: "kitty",
    mode: "regular",
    config: { shortcut: "ctrl+alt+y" },
  });
  const inline = await showBar(pi);
  await pi.reads("ctrl+alt+y to expand");
  await pi.key("ctrl+alt+y");
  await enlarged(pi, RED, inline);
  await pi.key("Escape");
  await pi.until("the transcript", (shot) => shot.box(RED)?.height === inline.height);
  await settings(pi, { shortcut: "" });
  await pi.enter("/reload");
  await pi.reads("/tgk open to load");
  await pi.sees(RED);
  await pi.key("ctrl+alt+y", "ctrl+alt+g");
  // Nothing should happen, and there is no sign of that to wait for.
  await sleep(1000);
  assert.equal((await pi.sees(RED)).height, inline.height);
});

test("/reload ends the renderer and keeps the picture, and a click runs the chart again", async ({
  launch,
}) => {
  const pi = await launch({ terminal: "kitty" });
  await showBar(pi);
  const running = await family(...(await pi.renderers()));
  await pi.enter("/reload");
  await pi.reads("click to load");
  await ended(running);
  const inline = await pi.sees(RED);
  assert.deepEqual(await pi.renderers(), []);
  await pi.click(inline);
  await enlarged(pi, RED, inline);
  assert.equal((await pi.renderers()).length, 1);
});

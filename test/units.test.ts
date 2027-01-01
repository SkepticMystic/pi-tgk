import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vite-plus/test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { getCellDimensions, setCellDimensions, visibleWidth } from "@earendil-works/pi-tui";
import { browse } from "../src/browser.ts";
import { DEFAULTS, loadConfig, parseConfig } from "../src/config.ts";
import { DIACRITICS } from "../src/diacritics.ts";
import { FullScreen, keyFrom } from "../src/fullscreen.ts";
import { newImageId, placeholderRows, transmit } from "../src/kitty.ts";
import { chooseGraphics, Screen } from "../src/screen.ts";
import {
  inlineCells,
  isRemote,
  printable,
  rejectFunctionText,
  wantedFrom,
  wantedFromArgument,
  withBodyColor,
  withClicks,
} from "../src/specs.ts";

test("placeholder rows encode the id, row and column, and measure one cell each", () => {
  const rows = placeholderRows(0x123456, { cols: 4, rows: 2 });
  assert.equal(rows.length, 2);
  assert.ok(rows[1]!.startsWith(`\x1b[38;2;18;52;86m\u{10EEEE}${DIACRITICS[1]}${DIACRITICS[0]}`));
  assert.ok(rows.every((row) => visibleWidth(row) === 4));
  assert.equal(visibleWidth(placeholderRows(0x123456, { cols: 100, rows: 1 }, 30)[0]!), 30);
  assert.deepEqual(placeholderRows(0x123456, { cols: 4, rows: 2 }, 0), []);
});

test("large PNGs are sent in chunks that join back together", () => {
  const png = "A".repeat(4096 * 2 + 8);
  const chunks = [
    ...transmit(70000, { cols: 3, rows: 2 }, { png }).matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g),
  ];
  assert.equal(chunks.length, 3);
  assert.match(chunks[0]![1]!, /a=T,q=2,i=70000,p=1,U=1,c=3,r=2,f=100,m=1/);
  assert.match(chunks[2]![1]!, /m=0/);
  assert.equal(chunks.map((chunk) => chunk[2]).join(""), png);
});

test("shared memory frames give their size, and tmux frames are wrapped", () => {
  const shm = transmit(
    70000,
    { cols: 3, rows: 2 },
    { shm: "/x", format: "rgb", width: 10, height: 5 },
  );
  assert.match(shm, /f=24,t=s,s=10,v=5,S=150;L3g=/);
  const tmux = transmit(70000, { cols: 3, rows: 2 }, { png: "AAAA" }, true);
  assert.ok(tmux.startsWith("\x1bPtmux;\x1b\x1b_G") && tmux.endsWith("\x1b\x1b\\\x1b\\"));
});

test("image ids need all three color channels and are never reused", () => {
  const first = newImageId(() => false);
  assert.ok(first >= 0x10000 && first <= 0xffffff);
  let calls = 0;
  newImageId(() => ++calls < 3);
  assert.equal(calls, 3);
});

test("graphics need a terminal that draws placeholders", () => {
  const auto = { graphics: "auto", transport: "auto" } as const;
  assert.equal(chooseGraphics({ TERM_PROGRAM: "ghostty" }, auto).mode, "shm");
  assert.equal(chooseGraphics({ TERM: "xterm-kitty", SSH_TTY: "/dev/pts/1" }, auto).mode, "png");
  assert.equal(chooseGraphics({ TERM_PROGRAM: "iTerm.app" }, auto).mode, "png");
  assert.equal(chooseGraphics({ TERM_PROGRAM: "WezTerm" }, auto).mode, "none");
  assert.equal(
    chooseGraphics({ TERM_PROGRAM: "WezTerm" }, { ...auto, graphics: "on" }).mode,
    "png",
  );
  assert.equal(
    chooseGraphics({ TERM_PROGRAM: "ghostty" }, { ...auto, graphics: "off" }).mode,
    "none",
  );
  for (const client of [
    "xterm-ghostty",
    "ghostty 1.3.1 xterm-ghostty",
    "iTerm2 3.6.1 xterm-256color",
    "kitty(0.43.1) xterm-kitty",
  ]) {
    assert.equal(chooseGraphics({}, auto, { client, passthrough: "all" }).mode, "png", client);
  }
  assert.equal(
    chooseGraphics({}, auto, { client: "WezTerm 2025 xterm-256color", passthrough: "all" }).mode,
    "none",
  );
  const lossy = chooseGraphics({}, auto, { client: "xterm-ghostty", passthrough: "on" });
  assert.equal(lossy.mode, "png");
  assert.match(lossy.reason, /hidden/);
  assert.match(
    chooseGraphics({}, auto, { client: "xterm-ghostty", passthrough: "off" }).reason,
    /allow-passthrough/,
  );
});

test("what a terminal can do is worked out along with its name", () => {
  const auto = { graphics: "auto", transport: "auto" } as const;
  const traits = (...args: Parameters<typeof chooseGraphics>) => {
    const { remote, pixelMouse } = chooseGraphics(...args);
    return { remote, pixelMouse };
  };
  const ghostty = { TERM_PROGRAM: "ghostty" };
  assert.deepEqual(traits(ghostty, auto), { remote: false, pixelMouse: true });
  for (const name of ["SSH_CONNECTION", "SSH_TTY"]) {
    assert.deepEqual(traits({ ...ghostty, [name]: "1" }, auto), { remote: true, pixelMouse: true });
  }
  assert.equal(traits({ TERM_PROGRAM: "iTerm.app" }, auto).pixelMouse, false);
  const tmux = { client: "xterm-ghostty", passthrough: "all" } as const;
  assert.deepEqual(traits({ SSH_TTY: "1" }, auto, tmux), { remote: true, pixelMouse: false });
  // It's needed even where no pictures can be drawn.
  assert.equal(traits({ SSH_TTY: "1" }, { ...auto, graphics: "off" }).remote, true);
});

test("input must name exactly one source", () => {
  assert.throws(() => wantedFrom({}, "/w"), /Provide one thing/);
  assert.throws(() => wantedFrom({ url: "a.com", svg: "<svg/>" }, "/w"), /url and svg/);
  assert.throws(() => wantedFrom({ chart: "" }, "/w"), /ECharts/);
  assert.throws(() => wantedFrom({ html: "  " }, "/w"), /non-empty/);
});

test("paths resolve against the working directory and addresses are left alone", () => {
  assert.equal(wantedFrom({ image: "a/b.png" }, "/w").spec.image, "/w/a/b.png");
  assert.equal(wantedFrom({ image: "@b.svg" }, "/w").kind, "svg");
  assert.equal(wantedFrom({ chart: {}, feed: "m.jsonl" }, "/w").spec.feed, "/w/m.jsonl");
});

test("local pages become file URLs with their query and fragment, and addresses are left alone", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-tgk-units-"));
  try {
    mkdirSync(join(directory, "site.com"));
    writeFileSync(join(directory, "site.com", "x.html"), "");
    writeFileSync(join(directory, "odd#name.html"), "");
    const url = (address: string) => wantedFrom({ url: address }, directory).spec.url;
    const file = (name: string) => pathToFileURL(join(directory, name)).href;
    assert.equal(url("./x.html"), file("x.html"));
    assert.equal(url("docs/x.html?a=1#b"), file("docs/x.html") + "?a=1#b");
    assert.equal(url("report.html#s"), file("report.html") + "#s");
    assert.equal(url("my page.html"), file("my page.html"));
    assert.equal(url("odd#name.html"), file("odd#name.html"));
    assert.equal(url("/abs/x.html?q"), "file:///abs/x.html?q");
    assert.equal(url("file:///abs/my page.html?q"), "file:///abs/my%20page.html?q");
    assert.equal(url("file://localhost/abs/x.html"), "file:///abs/x.html");
    assert.equal(url("site.com/x.html"), file("site.com/x.html"));
    assert.equal(url("nonsense"), file("nonsense"));
    for (const address of [
      "localhost:3000",
      "localhost/x.html",
      "example.com",
      "example.com/docs/x.html",
      "127.0.0.1:8/x.html",
      "https://a.com/x.html?q#f",
    ]) {
      assert.equal(url(address), address);
    }
    assert.equal(wantedFrom({ url: "docs/my page.html?a=1" }, directory).title, "my page.html");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("/tgk picks the kind from the file name", () => {
  const read = () => '{"title":{"text":"T"}}';
  assert.equal(wantedFromArgument("x.json", "/w", read).kind, "chart");
  assert.equal(wantedFromArgument("my shot.png", "/w", read).spec.image, "/w/my shot.png");
  assert.equal(wantedFromArgument("http://a.com/x.png", "/w", read).kind, "page");
});

test("/tgk takes a height anywhere, and says what is wrong with it", () => {
  const read = () => "{}";
  for (const argument of [
    "my shot.png --height 20",
    "--height 20 my shot.png",
    "my shot.png --height=20",
  ]) {
    const { spec, height } = wantedFromArgument(argument, "/w", read);
    assert.deepEqual([spec.image, height], ["/w/my shot.png", 20], argument);
  }
  assert.equal(wantedFromArgument("c.json --height 9", "/w", read).height, 9);
  assert.equal(
    wantedFromArgument("localhost:3000 --height 9", "/w", read).spec.url,
    "localhost:3000",
  );
  assert.equal(wantedFromArgument("--heights.png", "/w", read).spec.image, "/w/--heights.png");
  for (const argument of [
    "x.png --height",
    "--height x.png",
    "x.png --height 0",
    "x.png --height -3",
  ]) {
    assert.throws(() => wantedFromArgument(argument, "/w", read), /number of rows/, argument);
  }
  assert.throws(() => wantedFromArgument("--height 20", "/w", read), /Name a file/);
});

test("a broken chart file is reported as JSON, and scripts are left alone", () => {
  assert.throws(
    () => wantedFromArgument("a/c.json", "/w", () => '{"series": [1,}'),
    /^Error: c\.json isn't valid JSON: /,
  );
  for (const text of ["null", "3", "[]"]) {
    assert.throws(() => wantedFromArgument("c.json", "/w", () => text), /option object/, text);
  }
  assert.equal(wantedFromArgument("c.js", "/w", () => "option = {}").spec.chart, "option = {}");
});

test("an SVG is named by its own title, not by a tooltip on a shape", () => {
  const title = (svg: string) => wantedFrom({ svg }, "/w").title;
  assert.equal(
    title('<svg viewBox="0 0 9 9"><rect><title>tooltip</title></rect></svg>'),
    undefined,
  );
  assert.equal(
    title(
      '<?xml version="1.0"?>\n<!-- a > b -->\n<!DOCTYPE svg>\n<svg>\n <title>Flow</title></svg>',
    ),
    "Flow",
  );
  const start = Date.now();
  assert.equal(title("<!---->".repeat(500)), undefined);
  assert.equal(title(`${" ".repeat(4000)}<svg>`), undefined);
  assert.equal(title("<!DOCTYPE []>".repeat(20)), undefined);
  assert.ok(Date.now() - start < 500);
});

test("pages open in the browser, or are copied where there is none", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-tgk-browse-"));
  const { PATH } = process.env;
  const copied: string[] = [];
  const go = (url: string, remote = false) => browse(url, remote, (text) => copied.push(text));
  try {
    const opened = join(directory, "opened");
    const opener = (script: string) => {
      for (const name of ["open", "xdg-open"]) {
        writeFileSync(join(directory, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      }
    };
    opener(`printf %s "$1" > '${opened}'`);
    process.env.PATH = directory;
    assert.match(await go("https://a.com/?q=$(id)&b"), /Opened/);
    for (let tries = 0; !existsSync(opened) || readFileSync(opened, "utf8") === ""; tries += 1) {
      assert.ok(tries < 200, "timed out");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(readFileSync(opened, "utf8"), "https://a.com/?q=$(id)&b");
    assert.deepEqual(copied, []);
    process.env.PATH = join(directory, "nothing");
    assert.match(await go("https://b.com"), /Copied/);
    process.env.PATH = directory;
    assert.match(await go("https://c.com", true), /Copied/);
    assert.deepEqual(copied, ["https://b.com/", "https://c.com/"]);
    assert.throws(() => go("file:///etc/passwd"), /Not a web address/);
    // xdg-open starts, then finds no browser.
    opener("exit 3");
    assert.match(await go("https://d.com"), /Copied/);
    assert.deepEqual(copied.splice(0), ["https://b.com/", "https://c.com/", "https://d.com/"]);
    // It can also stay until the browser closes, and how it ends then no longer matters.
    opener("/bin/sleep 1; exit 3");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const opening = go("https://e.com");
    vi.advanceTimersByTime(1000);
    assert.match(await opening, /Opened/);
    assert.deepEqual(copied, []);
  } finally {
    vi.useRealTimers();
    process.env.PATH = PATH;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("functions written as JSON strings are rejected, and ordinary text is not", () => {
  const reject = (chart: unknown) => rejectFunctionText(chart, "chart", "x");
  assert.throws(
    () => reject({ tooltip: { valueFormatter: '(v) => v + "ms"' } }),
    /chart\.tooltip\.valueFormatter/,
  );
  assert.throws(
    () => reject({ series: [{ label: { formatter: "function (p) { return p }" } }] }),
    /series\[0\]\.label\.formatter/,
  );
  assert.throws(
    () => reject({ dataZoom: [{ labelFormatter: "(v) => v" }] }),
    /dataZoom\[0\]\.labelFormatter/,
  );
  reject({
    title: { text: "React => Vue" },
    yAxis: { axisLabel: { formatter: "{value} ms" } },
    xAxis: { data: ["x => y"] },
  });
  for (const formatter of ["function(p){}", "async function named (p) {}", "async x => x"]) {
    assert.throws(() => reject({ formatter }), /chart\.formatter/, formatter);
  }
  const started = performance.now();
  for (const start of ["function", "async", "function a", "(", ""]) {
    reject({ formatter: `${start}${" ".repeat(100_000)}!` });
  }
  assert.ok(performance.now() - started < 1000, "took too long over text that isn't a function");
});

test("loopback addresses are local and lookalikes are not", () => {
  for (const url of [
    "/w/x.html",
    "file:///x",
    "localhost:3000",
    "http://127.0.0.1:8",
    "http://[::1]/",
    "http://app.localhost",
  ]) {
    assert.equal(isRemote(url), false, url);
  }
  for (const url of [
    "example.com",
    "https://localhost.evil.com",
    "http://127.0.0.1.evil.com",
    "http://localhost@evil.com",
  ]) {
    assert.equal(isRemote(url), true, url);
  }
});

test("what lets a body's color fill the view goes first in the head, wherever that is", () => {
  const sent = (html: string) =>
    withBodyColor({ html }).html!.replace(/<style>:where.*?<\/script>/s, "[added]");
  assert.equal(
    sent("<!doctype html><HTML lang=en><Head><title>x</title></head>"),
    "<!doctype html><HTML lang=en><Head>[added]<title>x</title></head>",
  );
  assert.equal(
    sent('<html lang="en"><body>x</body></html>'),
    '<html lang="en">[added]<body>x</body></html>',
  );
  assert.equal(
    sent("<p>x</p>"),
    '<!doctype html><html><head><meta charset="utf-8">[added]</head><body><p>x</p></body></html>',
  );
  assert.deepEqual(withBodyColor({ svg: "<svg/>" }), { svg: "<svg/>" });
});

test("charts reach the renderer as JavaScript that says what was clicked", () => {
  const handlers = new Map<string, (event: object) => void>();
  const said: string[] = [];
  const draw = (chart: string | Record<string, unknown>) => {
    const scope: Record<string, any> = {
      myChart: { on: (name: string, handler: () => void) => handlers.set(name, handler) },
      console: { info: (text: string) => said.push(text) },
    };
    runInNewContext(withClicks({ chart }).chart as string, scope);
    return scope.option;
  };
  const option = draw(JSON.parse('{"n":1,"__proto__":{"m":2}}'));
  assert.deepEqual([option.n, Object.hasOwn(option, "__proto__")], [1, true]);
  assert.equal(draw("option = { n: 3 } // no semicolon").n, 3);
  const event = { componentType: "series", seriesIndex: 0, name: "mon", dataIndex: 2, value: 7 };
  handlers.get("click")!({ ...event, seriesName: "Speed", event: {} });
  handlers.get("click")!({ ...event, seriesName: "series\0" + "0" });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  handlers.get("click")!({ ...event, value: circular });
  assert.deepEqual(
    said.map((text) => JSON.parse(text.replace("tgk:action ", ""))),
    [
      { type: "click", component: "series", series: "Speed", seriesIndex: 0, name: "mon", index: 2, value: 7 }, // prettier-ignore
      { type: "click", component: "series", seriesIndex: 0, name: "mon", index: 2, value: 7 },
    ],
  );
});

test("sizes stay on screen", () => {
  const chart = wantedFrom({ chart: {} }, "/w");
  assert.deepEqual(inlineCells(chart, 100, 50, { width: 10, height: 20 }), { cols: 100, rows: 19 });
  assert.equal(inlineCells(chart, 400, 50, { width: 10, height: 20 }).rows, 36);
  assert.equal(inlineCells({ ...chart, height: 90 }, 100, 40, { width: 10, height: 20 }).rows, 36);
});

test("bad settings are reported and the good ones kept", () => {
  const { config, problems } = parseConfig({
    liveViews: 3,
    transport: "carrier pigeon",
    colour: 1,
    idleMinutes: -1,
  });
  assert.deepEqual(config, { ...DEFAULTS, liveViews: 3 });
  assert.equal(problems.length, 3);
  assert.equal(parseConfig([]).problems.length, 1);
});

test("pages from other machines need approval unless the settings say otherwise", () => {
  assert.equal(parseConfig({}).config.confirm, "remote");
  assert.equal(parseConfig({ confirm: "never" }).config.confirm, "never");
});

test("a mistake in the settings never turns off a safeguard", () => {
  const strict = { ...DEFAULTS, install: "never", confirm: "always" };
  assert.deepEqual(parseConfig({ confirm: "Always" }).config, { ...DEFAULTS, confirm: "always" });
  assert.deepEqual(parseConfig({ install: false }).config, { ...DEFAULTS, install: "never" });
  assert.deepEqual(parseConfig([]).config, strict);
  const directory = mkdtempSync(join(tmpdir(), "pi-tgk-config-"));
  try {
    assert.deepEqual(loadConfig(directory), { config: DEFAULTS, problems: [] });
    writeFileSync(join(directory, "tgk.json"), '{"confirm":"always","install":"never",}');
    const { config, problems } = loadConfig(directory);
    assert.deepEqual(config, strict);
    assert.match(problems[0]!, /isn't valid JSON/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("keys translate for the renderer", () => {
  const plain = { ctrl: false, shift: false, alt: false };
  assert.deepEqual(keyFrom("a"), { key: "a", ...plain });
  assert.deepEqual(keyFrom("é"), { key: "é", ...plain });
  assert.deepEqual(keyFrom(" "), { key: "space", ...plain });
  assert.deepEqual(keyFrom("\r"), { key: "return", ...plain });
  assert.deepEqual(keyFrom("\x1b[A"), { key: "up", ...plain });
  assert.deepEqual(keyFrom("\x1b[5~"), { key: "pageup", ...plain });
  assert.deepEqual(keyFrom("\x12"), { key: "r", ...plain, ctrl: true });
  assert.deepEqual(keyFrom("\x1b[1;3D"), { key: "left", ...plain, alt: true });
  assert.equal(keyFrom("\x1b[E"), undefined);
});

type Opened = { component: FullScreen; sent: Array<Record<string, any>> };

function fullScreen(view: object, screen: object = {}) {
  const sent: Opened["sent"] = [];
  const written: string[] = [];
  let closed = false;
  let interrupted = 0;
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const all = {
    kind: "chart",
    status: "live",
    page: {},
    images: { inline: 70000, full: 70001 },
    cells: { full: { cols: 80, rows: 22 } },
    ...view,
  };
  const component = new FullScreen({
    view: all,
    views: {
      input: (_view: unknown, request: object) => sent.push(request),
      openFull() {},
      fitFull() {},
      closeFull() {},
    },
    screen: {
      cols: 80,
      rows: 24,
      graphics: { mode: "png", tmux: false, terminal: "kitty", reason: "" },
      redraw() {},
      write: (data: string) => written.push(data),
      ...screen,
    },
    theme,
    close() {
      closed = true;
    },
    interrupted() {
      interrupted += 1;
    },
    question: () => undefined,
    browse: async (url: string) => `opened ${url}`,
  } as never);
  const footer = () => component.render(80).at(-1)!;
  footer();
  return {
    view: all as Record<string, any>,
    component,
    sent,
    footer,
    written,
    closed: () => closed,
    interrupted: () => interrupted,
  };
}

test("full screen says when something else gets the keys, unless they come straight back", async () => {
  const { component, interrupted } = fullScreen({});
  component.focused = true;
  component.focused = false;
  component.focused = true;
  await Promise.resolve();
  assert.equal(interrupted(), 0);
  component.focused = false;
  await Promise.resolve();
  assert.equal(interrupted(), 1);
});

test("quick zoom presses add up, although the page reports them later", () => {
  const { component, sent, view, footer } = fullScreen({ kind: "html", page: { zoom: 1 } });
  const levels = () => sent.filter(({ op }) => op === "zoom").map(({ level }) => level);
  component.handleInput("\x1f");
  component.handleInput("\x1f");
  assert.deepEqual(levels(), [0.9, 0.8]);
  view.page.zoom = 0.9;
  footer();
  component.handleInput("\x1f");
  assert.deepEqual(levels(), [0.9, 0.8, 0.75]);
  view.page.zoom = 0.75;
  footer();
  // Another page can have a level of its own.
  view.page.zoom = 1;
  footer();
  component.handleInput("\x1f");
  assert.equal(levels().at(-1), 0.9);
});

test("in tmux, full screen asks for every mouse movement, and gives that up afterwards", () => {
  const graphics = { mode: "png", tmux: true, terminal: "kitty in tmux", reason: "" };
  const { component, written } = fullScreen({}, { graphics });
  assert.deepEqual(written, ["\x1b[?1003h"]);
  component.dispose();
  assert.deepEqual(written, ["\x1b[?1003h", "\x1b[?1003l\x1b[?1002h"]);
  assert.deepEqual(fullScreen({}).written, []);
});

test("a frame in shared memory waits until the terminal has read the one before", async () => {
  vi.useFakeTimers();
  try {
    const listeners = new Set<(data: string) => unknown>();
    const written: string[] = [];
    const terminal = { kittyProtocolActive: true, write: (data: string) => written.push(data) };
    const screen = new Screen();
    screen.attach({
      terminal,
      addInputListener: (listener: (data: string) => unknown) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as never);
    const answer = () => [...listeners].map((listener) => listener("\x1b[0n"));
    const read: boolean[] = [];
    const draw = (mode: "shm" | "png") => {
      screen.graphics = { ...screen.graphics, mode };
      void screen.caughtUp().then((done) => read.push(done));
    };
    const count = async () => {
      await vi.advanceTimersByTimeAsync(0);
      return read.length;
    };
    // Somebody else's question.
    assert.deepEqual(answer(), [undefined]);
    draw("png");
    assert.equal(await count(), 1);
    assert.deepEqual(written, []);
    draw("shm");
    draw("shm");
    assert.deepEqual(written, ["\x1b[5n", "\x1b[5n"]);
    assert.equal(await count(), 1);
    assert.deepEqual(answer(), [{ consume: true }]);
    assert.equal(await count(), 2);
    // An answer that got lost holds up one frame, and not the ones after it.
    await vi.advanceTimersByTimeAsync(2000);
    assert.equal(await count(), 3);
    draw("shm");
    assert.equal(await count(), 3);
    answer();
    assert.equal(await count(), 4);
    // pi is quitting, so nobody would read the answer.
    terminal.kittyProtocolActive = false;
    draw("shm");
    assert.equal(await count(), 5);
    assert.equal(written.length, 3);
    assert.deepEqual(read, [true, true, false, true, true]);
  } finally {
    vi.useRealTimers();
  }
});

test("Ctrl+C copies from a running page, and closes anything else", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const press = (view: object, on: string) => {
    Object.defineProperty(process, "platform", { ...platform, value: on });
    const { component, sent, closed } = fullScreen(view);
    component.handleInput("\x03");
    return closed() ? "closed" : sent.map(({ op, key, ctrl }) => [op, key, ctrl]);
  };
  try {
    assert.deepEqual(press({ kind: "page", open: true }, "linux"), [["key", "c", true]]);
    assert.deepEqual(press({ kind: "html", open: true }, "linux"), [["key", "c", true]]);
    assert.equal(press({ kind: "page", open: false }, "linux"), "closed");
    assert.equal(press({ kind: "chart", open: true }, "linux"), "closed");
    assert.equal(press({ kind: "page", open: true }, "darwin"), "closed");
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("the mouse is followed to the pixel where the terminal can", () => {
  const before = getCellDimensions();
  const ghostty = {
    tui: { mode: "regular", addInputListener: () => () => {} },
    graphics: { pixelMouse: true },
  };
  const move = ({ component, sent }: Opened, x: number, y: number) => {
    component.handleInput(`\x1b[<35;${x};${y}M`);
    const last = sent.at(-1);
    return last === undefined ? undefined : [last.kind, last.x, last.y];
  };
  const usesPixels = (screen: object) => {
    const view = fullScreen({}, screen);
    view.component.dispose();
    return view.written.join("").includes("\x1b[?1016h");
  };
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    setCellDimensions({ widthPx: 9, heightPx: 18 });
    assert.equal(usesPixels(ghostty), false, "the cell size isn't known");
    setCellDimensions({ widthPx: 10, heightPx: 20 });
    assert.equal(usesPixels({ ...ghostty, tui: { mode: "fullscreen" } }), false);
    assert.equal(usesPixels({ ...ghostty, graphics: { pixelMouse: false } }), false);
    const screen = { ...ghostty, cols: 80 };
    const view = fullScreen({}, screen);
    assert.ok(view.written.join("").includes("\x1b[?1016h"));
    // The toolbar is the first row, 20 pixels high.
    assert.equal(move(view, 26, 20), undefined);
    assert.deepEqual(move(view, 26, 36), ["move", 2.5, 0.75]);
    assert.deepEqual(move(view, 0, 36), ["move", 0, 0.75]);
    // A new font size changes how many cells fit.
    const asked = () => view.written.filter((data) => data === "\x1b[16t").length;
    assert.equal(asked(), 1);
    view.footer();
    assert.equal(asked(), 1);
    setCellDimensions({ widthPx: 20, heightPx: 40 });
    assert.deepEqual(move(view, 51, 71), ["move", 2.5, 0.75]);
    view.component.dispose();
    assert.ok(stdout.mock.calls.some(([data]) => String(data).includes("\x1b[?1016l")));
  } finally {
    stdout.mockRestore();
    setCellDimensions(before);
  }
});

test("in regular mode the mouse doesn't make pi draw, unless it changed something", async () => {
  const listeners = new Set<(data: string) => { consume?: boolean } | undefined>();
  let redraws = 0;
  const { component, sent, footer } = fullScreen(
    { kind: "page", page: { url: "https://a.com" } },
    {
      tui: {
        mode: "regular",
        addInputListener: (listener: (data: string) => undefined) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      graphics: { pixelMouse: false },
      redraw: () => {
        redraws += 1;
      },
    },
  );
  const consumed = (data: string) => [...listeners].some((listener) => listener(data)?.consume);
  const move = "\x1b[<35;6;6M";
  assert.equal(consumed(move), false, "a dialog on top has the focus");
  component.focused = true;
  assert.equal(consumed(move), true);
  assert.equal(consumed("a"), false);
  assert.deepEqual([sent.length, sent[0]!.kind, redraws], [1, "move", 0]);

  const toolbar = component.render(80)[0]!;
  const press = (x: number, y: number) => consumed(`\x1b[<0;${x + 1};${y + 1}M`);
  press(visibleWidth(toolbar.slice(0, toolbar.indexOf("browser"))), 0);
  await vi.waitUntil(() => footer().startsWith("opened https://a.com"));
  redraws = 0;
  press(5, 5);
  assert.equal(redraws, 1);
  assert.doesNotMatch(footer(), /^opened/);

  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  component.dispose();
  stdout.mockRestore();
  assert.equal(listeners.size, 0);
});

test("a scaled-down image says so", () => {
  const image = { kind: "image", natural: { width: 3200, height: 1700 } };
  const footer = (shown?: object) =>
    fullScreen({ ...image, shown })
      .footer()
      .trim();
  assert.equal(footer({ width: 1280, height: 680 }), "3200×1700 · shown at 40% · Esc to return");
  assert.equal(footer({ width: 3200, height: 1700 }), "3200×1700 · Esc to return");
  assert.equal(footer(), "3200×1700 · Esc to return");
});

test("a menu starts at its current value, and again when it is replaced", () => {
  const items = (selected: number) =>
    [1, 2, 3].map((id) => ({ id, label: `o${id}`, selected: id === selected, enabled: true }));
  const { view, component, sent, footer } = fullScreen({ menu: items(3) });
  assert.match(footer(), /o3.*3 of 3/);
  component.handleInput("\r");
  assert.deepEqual(sent, [{ op: "menu", item: 3 }]);
  view.menu = items(2);
  component.handleInput("\r");
  assert.deepEqual(sent[1], { op: "menu", item: 2 });
});

test("dialogs can be answered with the mouse", () => {
  for (const [kind, label, accept] of [
    ["confirm", "[ Enter: OK ]", true],
    ["prompt", "[ Esc: Cancel ]", false],
    ["alert", "[ Enter: Continue ]", true],
  ] as const) {
    const { view, component, sent, footer } = fullScreen({
      dialog: { kind, message: "Sure? 日本 ".repeat(20), answer: "me" },
    });
    const line = footer();
    const x = visibleWidth(line.slice(0, line.indexOf(label)));
    const press = (at: number) => component.handleInput(`\x1b[<0;${at + 1};24M`);
    press(x - 1);
    // A middle click pastes in many terminals, so it must not agree to anything.
    for (const button of [1, 2]) component.handleInput(`\x1b[<${button};${x + 1};24M`);
    assert.deepEqual(sent, [], kind);
    press(x + visibleWidth(label) - 1);
    press(x);
    assert.deepEqual(sent, [{ op: "dialog", accept, text: "me" }], kind);
    assert.equal(view.dialog, undefined);
  }
});

test("a long menu shows what fits, and every option can be reached with the mouse", () => {
  const menu = Array.from({ length: 40 }, (_, id) => ({
    id,
    label: `option ${id}`,
    selected: id === 20,
    enabled: true,
  }));
  const { component, sent, footer } = fullScreen({ menu });
  const press = (label: string) => {
    const line = footer();
    assert.equal(visibleWidth(line), 80);
    assert.ok(line.includes(label), `${label} in ${line}`);
    component.handleInput(`\x1b[<0;${line.indexOf(label) + 1};24M`);
  };
  assert.match(footer(), /^‹ .*option 20 .*› .*21 of 40/);
  for (let tries = 0; !footer().includes("option 39 "); tries += 1) {
    assert.ok(tries < 40);
    press("›");
  }
  assert.doesNotMatch(footer(), /›/);
  while (!footer().includes("option 0 ")) press("‹");
  press("option 0");
  assert.deepEqual(sent, [{ op: "menu", item: 0 }]);
});

test("a narrow window keeps the chosen option readable, and the way out", () => {
  const options = ["production", "staging", "testing"].map((label, id) => ({
    id,
    label,
    selected: id === 0,
    enabled: true,
  }));
  const { component } = fullScreen({ menu: options });
  assert.match(component.render(40).at(-1)!, /^production  ›  \[ Esc: Cancel \]/);
  assert.match(component.render(20).at(-1)!, /^production  ›/);
  const page = fullScreen({ kind: "page", page: { url: "https://a.com" } });
  assert.match(page.component.render(80)[0]!, /↗ browser {2}✕ close/);
  assert.match(page.component.render(50)[0]!, /\+ {2}✕ close/);
});

test("the browser button's result makes way for what happens next", async () => {
  const { view, component, footer } = fullScreen({ kind: "page", page: { url: "https://a.com" } });
  const button = component.render(80)[0]!.indexOf("↗");
  component.handleInput(`\x1b[<0;${button + 1};1M`);
  await vi.waitUntil(() => footer().startsWith("opened https://a.com"));
  assert.equal(view.hover, undefined);
  component.handleInput("a");
  assert.doesNotMatch(footer(), /opened/);
});

test("one long option still leaves room for the rest of the bar", () => {
  const { component, sent, footer } = fullScreen({
    menu: [{ id: 1, label: "long ".repeat(40), selected: true, enabled: true }],
  });
  const line = footer().replaceAll("\x1b[0m", "");
  assert.match(line, /…  1 of 1 .*\[ Esc: Cancel \]/);
  component.handleInput(`\x1b[<0;${line.indexOf("[ Esc") + 1};24M`);
  assert.deepEqual(sent, [{ op: "menu", item: undefined }]);
});

test("the mouse reaches the page only on the picture", () => {
  const { component, sent } = fullScreen({});
  const mouse = (code: number, x: number, y: number, end = "M") =>
    component.handleInput(`\x1b[<${code};${x + 1};${y + 1}${end}`);
  const kinds = () => sent.splice(0).map((request) => request.kind ?? request.op);
  mouse(0, 5, 23);
  mouse(0, 5, 23, "m");
  mouse(64, 5, 23);
  mouse(0, 5, 0);
  mouse(0, 5, 0, "m");
  assert.deepEqual(kinds(), []);
  mouse(35, 5, 22);
  mouse(35, 5, 23);
  mouse(35, 6, 23);
  assert.deepEqual(kinds(), ["move", "leave"]);
  // A drag may end outside, or the page would think the button is still down.
  mouse(0, 5, 22);
  mouse(32, 5, 23);
  mouse(0, 5, 23, "m");
  assert.deepEqual(kinds(), ["press", "move", "release", "leave"]);
});

test("sideways scrolling and extra mouse buttons are not mistaken for others", () => {
  const { component, sent } = fullScreen({});
  for (const code of [64, 65, 66, 67, 128, 129]) component.handleInput(`\x1b[<${code};6;6M`);
  assert.deepEqual(
    sent.map(({ op, dx, dy }) => [op, dx, dy]),
    [
      ["wheel", 0, -3],
      ["wheel", 0, 3],
      ["wheel", -3, 0],
      ["wheel", 3, 0],
    ],
  );
});

test("emoji that arrive in halves are sent whole", () => {
  const { view, component, sent } = fullScreen({});
  for (const half of "😀".split("")) component.handleInput(half);
  component.handleInput("a");
  assert.deepEqual(sent, [
    { op: "text", text: "😀" },
    { op: "key", key: "a", ctrl: false, shift: false, alt: false },
  ]);
  view.dialog = { kind: "prompt", message: "", answer: "" };
  for (const half of "😀".split("")) component.handleInput(half);
  assert.equal(view.dialog.answer, "😀");
});

test("a long dialog message leaves room for the answer and the keys", () => {
  const { footer } = fullScreen({
    dialog: { kind: "prompt", message: "Where to? ".repeat(20), answer: "staging" },
  });
  assert.match(footer(), /^Where to\?.*staging▏.*\[ Esc: Cancel \]/);
  assert.equal(visibleWidth(footer()), 80);
});

test("an error shows below the view, without hiding the way back or a tooltip", () => {
  const { view, footer } = fullScreen({
    problems: 1,
    errors: [`boom\x1b[2J ${"x".repeat(200)}`],
  });
  assert.match(footer(), /^✗ boom \[2J x+.*Esc to return/);
  assert.equal(visibleWidth(footer()), 80);
  view.hover = "https://a.com";
  assert.match(footer(), /^https:\/\/a\.com/);
});

test("the zoom keys are offered only where the terminal passes them on", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const auto = { graphics: "auto", transport: "auto" } as const;
  const hint = (term: string, on: string, inTmux = false) => {
    Object.defineProperty(process, "platform", { ...platform, value: on });
    const graphics = inTmux
      ? chooseGraphics({}, auto, { client: term, passthrough: "all" })
      : chooseGraphics({ TERM: term }, auto);
    return fullScreen({ kind: "html" }, { graphics }).component.render(120).at(-1)!;
  };
  try {
    for (const inTmux of [false, true]) {
      assert.match(hint("xterm-ghostty", "linux", inTmux), /− \+ above to zoom/);
      assert.doesNotMatch(hint("xterm-ghostty", "linux", inTmux), /Ctrl\+−/);
    }
    assert.match(hint("xterm-ghostty", "darwin"), /Ctrl\+−\/\+ zoom/);
    assert.match(hint("xterm-kitty", "linux"), /Ctrl\+−\/\+ zoom/);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("only web pages offer the browser", async () => {
  const { component, footer } = fullScreen({ kind: "page", page: { url: "https://a.com/" } });
  const toolbar = component.render(80)[0]!;
  assert.equal(visibleWidth(toolbar), 80);
  const x = visibleWidth(toolbar.slice(0, toolbar.indexOf("↗")));
  component.handleInput(`\x1b[<0;${x + 1};1M`);
  await Promise.resolve();
  assert.match(footer(), /^opened https:\/\/a\.com\//);
  for (const url of ["file:///w/x.html", "about:blank", undefined]) {
    assert.doesNotMatch(
      fullScreen({ kind: "page", page: { url } }).component.render(80)[0]!,
      /browser/,
    );
  }
});

test("page text cannot carry escape sequences", () => {
  assert.equal(printable("a\x1b]52;c;x\x07b\nc\x9b31m"), "a ]52;c;x b c 31m");
});

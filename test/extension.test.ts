// Loads the real extension into a stand-in for pi.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vite-plus/test";
import { type Component, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import tgk from "../src/index.ts";

type Handler = (...args: any[]) => any;
const FAKE = join(import.meta.dirname, "fixtures", "fake-tg.mjs");
const saved = { ...process.env };
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  // Restore in place: on Node 24, child processes don't see changes made to a replaced process.env.
  for (const name of Object.keys(process.env)) {
    if (!Object.hasOwn(saved, name)) delete process.env[name];
  }
  Object.assign(process.env, saved);
});

async function load({ mode = "fullscreen", config = {}, term = "ghostty" } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pi-tgk-ext-"));
  const log = join(directory, "requests");
  for (const name of [
    "TMUX",
    "SSH_TTY",
    "SSH_CONNECTION",
    "ZELLIJ",
    "STY",
    "CMUX_SURFACE_ID",
    "HC_TERMINAL_ID",
    "LC_TERMINAL",
  ])
    delete process.env[name];
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: directory,
    TERM_PROGRAM: term,
    TERM: "xterm",
    FAKE_TG_LOG: log,
  });
  writeFileSync(
    join(directory, "tgk.json"),
    JSON.stringify({ tgPath: FAKE, transport: "png", ...config }),
  );
  const tools = new Map<string, any>();
  const events = new Map<string, Handler>();
  const entries: any[] = [];
  const commands = new Map<string, any>();
  const shortcuts: string[] = [];
  const notices: string[] = [];
  const written: string[] = [];
  let queries = 0;
  let renderer: Handler = () => {};
  let background = { r: 30, g: 30, b: 46 };
  const theme = {
    appearance: "dark",
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
  const tui = {
    mode,
    requestRender() {},
    terminal: { rows: 40, columns: 100, write: (data: string) => written.push(data) },
    queryTerminalColors: async () => {
      queries += 1;
      return { background };
    },
  };
  let widget: Component | undefined;
  let overlay: { component: Component & { dispose(): void }; done: () => void } | undefined;
  const ctx = {
    cwd: directory,
    mode: "tui",
    hasUI: true,
    model: { input: ["text", "image"] },
    ui: {
      theme,
      setStatus() {},
      notify: (text: string) => notices.push(text),
      setWidget: (_key: string, factory: Handler) => {
        widget = factory(tui, theme);
      },
      select: async (_title: string, options: string[]) => options[0],
      custom: (factory: Handler) =>
        new Promise<void>((resolve) => {
          const done = () => {
            overlay?.component.dispose();
            overlay = undefined;
            resolve();
          };
          overlay = { component: factory(tui, theme, {}, done), done };
        }),
    },
  };
  tgk({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    registerShortcut: (key: string) => shortcuts.push(key),
    registerEntryRenderer: (_type: string, handler: Handler) => {
      renderer = handler;
    },
    appendEntry: (_type: string, data: unknown) => entries.push({ data }),
    on: (name: string, handler: Handler) => events.set(name, handler),
  } as never);
  await events.get("session_start")!({}, ctx);
  close = async () => {
    await events.get("session_shutdown")!({ reason: "reload" });
    rmSync(directory, { recursive: true, force: true });
  };
  const show = (params: object) =>
    tools.get("tgk_show").execute("id", params, undefined, undefined, ctx);
  const draw = (result: any, args: object, isError = false): Component =>
    tools.get("tgk_show").renderResult(result, { expanded: false, isPartial: false }, theme, {
      args,
      cwd: directory,
      isError,
    });
  return {
    ctx,
    tui,
    theme,
    tools,
    commands,
    shortcuts,
    notices,
    written,
    entries,
    events,
    show,
    draw,
    directory,
    entry: (value: unknown) => renderer(value, { expanded: false }, theme) as Component,
    overlay: () => overlay,
    widget: () => widget!,
    queries: () => queries,
    setBackground: (color: typeof background) => {
      background = color;
    },
    requests: () =>
      !existsSync(log)
        ? []
        : readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
  };
}

const until = async (done: () => boolean) => {
  for (let tries = 0; !done(); tries += 1) {
    assert.ok(tries < 300, "timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const click = { type: "click", button: "left", x: 1, y: 1 } as TuiMouseEvent;
const at = (type: string, x: number, y: number) =>
  ({ type, x, y, button: "left", shift: false, alt: false, ctrl: false }) as TuiMouseEvent;

test("registers its tools, command and shortcut", async () => {
  const pi = await load();
  assert.deepEqual([...pi.tools.keys()], ["tgk_show", "tgk_update"]);
  assert.deepEqual([...pi.commands.keys()], ["tgk"]);
  assert.deepEqual(pi.shortcuts, ["ctrl+alt+g"]);
  assert.deepEqual(pi.widget().render(80), []);
});

test("charts hold still when motion is off", async () => {
  const pi = await load({ config: { motion: false } });
  await pi.show({ chart: {} });
  const themes = pi.requests().filter((request) => request.op === "theme");
  assert.ok(themes.length > 0 && themes.every((request) => request.motion === false));
});

test("a card fits its width and holds the picture", async () => {
  const pi = await load();
  const args = { chart: {}, title: "A \x1b]0;pwned\x07title" };
  const card = pi.draw(await pi.show(args), args);
  for (const width of [100, 40, 9]) {
    const lines = card.render(width);
    assert.ok(
      lines.every((line) => visibleWidth(line) <= width),
      `overflowed ${width}`,
    );
    assert.ok(lines.some((line) => line.includes("\u{10EEEE}")));
  }
  assert.doesNotMatch(card.render(100)[0]!, /[\x07\x1b]/);
  assert.match(card.render(100)[0]!, /click to expand/);
});

test("full screen forwards input, answers dialogs, and leaves cleanly", async () => {
  const pi = await load();
  const args = { html: "<p>x</p>", title: "Page" };
  const card = pi.draw(await pi.show(args), args);
  assert.deepEqual(card.handleMouse!(click), { handled: true });
  const { component } = pi.overlay()!;
  // The stand-in renderer opens a prompt whose text tries to escape.
  await until(() => component.render(100).at(-1)!.includes("Name?"));
  const lines = component.render(100);
  assert.equal(lines.length, 40);
  assert.ok(lines.every((line) => visibleWidth(line) <= 100));
  assert.doesNotMatch(lines.at(-1)!, /\x1b\]52|\x1b\[2J|\x07/);
  component.handleInput!("!");
  component.handleInput!("\r");
  component.handleInput!("q");
  component.handleInput!("\x1b[200~pasted\x1b[201~");
  component.handleMouse!(at("press", 10, 11));
  component.handleMouse!({ ...at("wheel", 10, 11), wheelDelta: 3 });
  component.handleMouse!(at("press", 20, 0));
  component.handleInput!("\x1b");
  assert.equal(pi.overlay(), undefined);
  await until(() => pi.requests().some((request) => request.op === "reload"));
  const sent = (op: string) => pi.requests().find((request) => request.op === op);
  assert.equal(sent("dialog").accept, true);
  assert.match(sent("dialog").text, /me!$/);
  assert.equal(sent("key").key, "q");
  assert.equal(sent("text").text, "pasted");
  assert.deepEqual([sent("pointer").x, sent("pointer").y], [10.5, 10.5]);
  assert.equal(sent("wheel").dy, 3);
  assert.ok(sent("reload"));
});

test("closing with a dialog open answers it, so the page can carry on", async () => {
  const pi = await load();
  const args = { chart: {} };
  pi.draw(await pi.show(args), args).handleMouse!(click);
  await until(() => pi.overlay()!.component.render(100).at(-1)!.includes("Name?"));
  pi.overlay()!.done();
  await until(() =>
    pi.requests().some((request) => request.op === "dialog" && request.accept === false),
  );
});

test("regular mode borrows the mouse and always gives it back", async () => {
  const pi = await load({ mode: "regular" });
  const args = { chart: {} };
  pi.draw(await pi.show(args), args).handleMouse!(click);
  assert.ok(pi.written.some((data) => data.includes("\x1b[?1003h")));
  const real = process.stdout.write;
  const out: string[] = [];
  process.stdout.write = ((data: string) => out.push(data) > 0) as never;
  try {
    // pi shuts extensions down before it disposes their overlays.
    const { component } = pi.overlay()!;
    component.handleInput!("\x1b[<0;11;12M");
    await pi.events.get("session_shutdown")!({ reason: "reload" });
    component.dispose();
  } finally {
    process.stdout.write = real;
  }
  assert.ok(out.join("").includes("\x1b[?1003l"));
  assert.ok(
    pi
      .requests()
      .some((request) => request.op === "pointer" && request.x === 10.5 && request.y === 10.5),
  );
});

test("a resumed session shows the picture again, even from loosely typed arguments", async () => {
  const pi = await load();
  const result = await pi.show({ chart: {}, title: "2024" });
  await pi.events.get("session_shutdown")!({ reason: "reload" });
  const again = await load({ config: { tgPath: "/nope" } });
  const card = again.draw(result, { chart: {}, title: 2024, url: null, height: null });
  assert.match(card.render(100)[0]!, /2024.*click to load/);
  // Its picture isn't in this cache, so the empty box goes away.
  await until(() => card.render(100).length === 1);
  assert.match(
    again.draw({ ...result, details: { view: "other" } }, { chart: 5, svg: 1 }).render(100)[0]!,
    /Shown inline/,
  );
});

test("charts follow the terminal from dark to light", async () => {
  const pi = await load();
  await pi.show({ chart: {} });
  const themes = () =>
    pi
      .requests()
      .filter((request) => request.op === "theme")
      .map((request) => request.background);
  await until(() => themes().at(-1) === "#1e1e2e");
  pi.setBackground({ r: 255, g: 255, b: 255 });
  pi.theme.appearance = "light";
  pi.widget().invalidate();
  await until(() => themes().at(-1) === "#ffffff");
});

test("the terminal is never asked for its colors once pi stops reading the replies", async () => {
  process.env.FAKE_TG = "slow-exit";
  const pi = await load();
  await until(() => pi.queries() === 1);
  await pi.show({ chart: {} });
  // pi's own TUI has stopped, but another extension's session_shutdown handler is still running.
  const paused = vi.spyOn(process.stdin, "isPaused").mockImplementation(() => true);
  pi.widget().invalidate();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(pi.queries(), 1);
  paused.mockRestore();
  // Leaving fullscreen mode invalidates the widget just before session_shutdown, and the renderer takes its time.
  pi.widget().invalidate();
  const started = Date.now();
  const closing = pi.events.get("session_shutdown")!({ reason: "quit" });
  pi.widget().invalidate();
  await closing;
  assert.ok(Date.now() - started > 150, "the renderer was too quick to show the problem");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(pi.queries(), 1);
});

test("on quitting, pictures are sent after everything else pi prints", async () => {
  const pi = await load();
  await pi.show({ chart: {} });
  await until(() => pi.requests().some((request) => request.op === "ack"));
  const known = process.listeners("exit");
  await pi.events.get("session_shutdown")!({ reason: "quit" });
  const added = process.listeners("exit").filter((listener) => !known.includes(listener));
  assert.equal(added.length, 1);
  process.off("exit", added[0]!);
  const out: string[] = [];
  const write = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(((data: string) => out.push(data) > 0) as never);
  added[0]!(0);
  write.mockRestore();
  assert.match(out.join(""), /\x1b_Ga=T/);
});

test("/tgk shows files, and reports trouble without escape sequences", async () => {
  const pi = await load({ config: { shortcut: "" } });
  writeFileSync(join(pi.directory, "c.json"), '{"series":[]}');
  const run = (args: string) => pi.commands.get("tgk").handler(args, pi.ctx);
  await run("c.json");
  assert.equal(pi.entries[0].data.wanted.kind, "chart");
  assert.ok(pi.entry(pi.entries[0]).render(100).length > 5);
  await run("status");
  assert.match(pi.notices.at(-1)!, /tgk 0\.2\.0.*\n.*Ghostty, live views over inline PNG/);
  writeFileSync(join(pi.directory, "bad.json"), '{"fake":"fatal"}');
  await run("bad.json");
  assert.equal(pi.notices.at(-1), "bad  [2Joption");
  await run("missing.json");
  assert.match(pi.notices.at(-1)!, /ENOENT/);
  assert.deepEqual(pi.shortcuts, []);
});

test("/tgk open names views as their cards do", async () => {
  const pi = await load();
  const chart = (await pi.show({ chart: "option = {}" })).details.view;
  const page = (await pi.show({ url: "localhost/ticking" })).details.view;
  let offered: string[] = [];
  pi.ctx.ui.select = async (_title, options) => {
    offered = options;
    return undefined as never;
  };
  await until(() => {
    void pi.commands.get("tgk").handler("open", pi.ctx);
    return offered[0]?.includes("Inbox") === true;
  });
  assert.match(offered[0]!, new RegExp(`^Page · .*Inbox \\(${page}\\)$`));
  assert.equal(offered[1], `Chart (${chart})`);
});

test("unsupported terminals say so and never receive graphics", async () => {
  const pi = await load({ term: "WezTerm" });
  const args = { chart: {} };
  const result = await pi.show(args);
  assert.match(result.content[0].text, /can't show live views/);
  assert.doesNotMatch(pi.draw(result, args).render(100).join(""), /\u{10EEEE}/u);
  assert.deepEqual(pi.written, []);
});

test("shutdown finishes even when nothing else keeps the process alive", () => {
  // In a process of its own: here, the test runner would keep it alive and hide the problem.
  const script = `
    import tgk from ${JSON.stringify(join(import.meta.dirname, "../src/index.ts"))}
    const events = new Map(), tools = new Map(), no = () => {}
    tgk({ registerTool: t => tools.set(t.name, t), registerCommand: no, registerShortcut: no, registerEntryRenderer: no, on: (n, h) => events.set(n, h) })
    const ctx = { cwd: '/', mode: 'print', hasUI: false, ui: { setStatus: no } }
    await events.get('session_start')({}, ctx)
    await tools.get('tgk_show').execute('id', { chart: {} }, undefined, undefined, ctx)
    await events.get('session_shutdown')({ reason: 'quit' })
    console.log('finished')`;
  const directory = mkdtempSync(join(tmpdir(), "pi-tgk-exit-"));
  writeFileSync(join(directory, "tgk.json"), JSON.stringify({ tgPath: FAKE }));
  try {
    const env = { ...process.env, PI_CODING_AGENT_DIR: directory };
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      env,
      encoding: "utf8",
      timeout: 8000,
    });
    assert.match(out, /finished/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

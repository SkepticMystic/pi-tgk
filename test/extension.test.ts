// Loads the real extension into a stand-in for pi.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, test, vi } from "vite-plus/test";
import { type Component, Markdown, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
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

async function load({
  mode = "fullscreen",
  config = {},
  term = "ghostty",
  directory = mkdtempSync(join(tmpdir(), "pi-tgk-ext-")),
  entries = [] as any[],
} = {}) {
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
  const emitted: Array<[string, any]> = [];
  const commands = new Map<string, any>();
  const shortcuts: string[] = [];
  const notices: string[] = [];
  const written: string[] = [];
  let queries = 0;
  let renderer: Handler = () => {};
  let transformer: Handler = () => {};
  let refreshes = 0;
  let background = { r: 30, g: 30, b: 46 };
  const listeners = new Set<Handler>();
  /** Those that pi carries over when it changes its mode. */
  const lasting = new Set<Handler>();
  const theme = {
    appearance: "dark",
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
  const tui = {
    mode,
    addInputListener: (listener: Handler) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    requestRender() {},
    invalidate: () => {
      refreshes += 1;
    },
    terminal: {
      rows: 40,
      columns: 100,
      kittyProtocolActive: true,
      write: (data: string) => written.push(data),
    },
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
    sessionManager: { getEntries: () => entries },
    ui: {
      theme,
      setStatus() {},
      notify: (text: string) => notices.push(text),
      onTerminalInput: (listener: Handler) => {
        listeners.add(listener);
        lasting.add(listener);
        return () => {
          listeners.delete(listener);
          lasting.delete(listener);
        };
      },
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
    registerMarkdownTransformer: (handler: Handler) => {
      transformer = handler;
    },
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data }),
    on: (name: string, handler: Handler) => events.set(name, handler),
    events: { emit: (name: string, data: unknown) => emitted.push([name, data]) },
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
    emitted,
    /** What the model hears when the user sends a prompt. */
    news: async (): Promise<string | undefined> =>
      (await events.get("before_agent_start")!({ systemPromptOptions: {} }))?.message.content,
    show,
    draw,
    directory,
    entry: (value: unknown) => renderer(value, { expanded: false }, theme) as Component,
    reply: (markdown: string, context: object = {}): string =>
      transformer(markdown, {
        messageType: "assistant",
        isStreaming: false,
        availableWidth: 98,
        ...context,
      }),
    refreshes: () => refreshes,
    /** What the terminal sends. Returns whether extensions let it through to pi. */
    input: (data: string) => ![...listeners].some((listener) => listener(data)?.consume),
    /** What pi does when the user changes "TUI mode": a new renderer, with the same widgets. */
    switchMode: (to: string) => {
      tui.mode = to;
      listeners.clear();
      for (const listener of lasting) listeners.add(listener);
    },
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
            .split("\n")
            // What follows the last line break is empty, or a line that is still being written.
            .slice(0, -1)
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
  assert.deepEqual([...pi.tools.keys()], ["tgk_show", "tgk_update", "tgk_close"]);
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

test("the terminal's answers still arrive after pi changes its mode", async () => {
  const pi = await load({ config: { transport: "shm" } });
  const asked = () => pi.written.filter((data) => data === "\x1b[5n").length;
  const acks = () => pi.requests().filter(({ op }) => op === "ack");
  for (const mode of ["regular", "fullscreen"]) {
    pi.switchMode(mode);
    const [before, acked] = [asked(), acks().length];
    const showing = pi.show({ chart: {} });
    await until(() => asked() === before + 1);
    assert.equal(pi.input("\x1b[0n"), false, `nobody took the answer in ${mode} mode`);
    await until(() => acks().length === acked + 1);
    assert.equal(acks().at(-1).shown, true);
    await showing;
  }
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

test("a question waits until the user leaves full screen, and says so there", async () => {
  const pi = await load();
  const args = { html: "<p>x</p>" };
  pi.draw(await pi.show(args), args).handleMouse!(click);
  const { component } = pi.overlay()!;
  // The stand-in renderer opens a prompt, which comes first.
  await until(() => component.render(100).at(-1)!.includes("Name?"));
  component.handleInput!("\r");
  const asked: string[] = [];
  pi.ctx.ui.select = async (title: string, options: string[], { signal }: any = {}) => {
    if (signal?.aborted) return undefined;
    asked.push(title);
    return options[0];
  };
  const url = "http://example.com/";
  const cancelled = new AbortController();
  const [first, second] = [new AbortController().signal, cancelled.signal].map((signal) =>
    pi.tools.get("tgk_show").execute("id", { url }, signal, undefined, pi.ctx),
  );
  const refused = assert.rejects(second, /Cancelled/);
  await until(() => component.render(100).at(-1)!.includes(`${url}?  Esc to answer`));
  cancelled.abort();
  await refused;
  component.handleInput!("\r");
  assert.match(component.render(100).at(-1)!, /Esc to answer/);
  assert.deepEqual(asked, []);
  component.handleInput!("\x1b");
  await first;
  assert.deepEqual(asked, [`Show page: ${url}?`]);
});

test("full screen makes way for another extension's question, and typing in the page doesn't answer it", async () => {
  const pi = await load();
  const args = { html: "<p>x</p>" };
  const card = pi.draw(await pi.show(args), args);
  const open = () => {
    card.handleMouse!(click);
    return Object.assign(pi.overlay()!.component, { focused: true });
  };
  open().handleInput!("\x1b");
  assert.equal(pi.overlay(), undefined);
  assert.equal(pi.input("\r"), true);
  await Promise.resolve();

  const view = open();
  vi.useFakeTimers();
  try {
    view.focused = false;
    await Promise.resolve();
    assert.equal(pi.overlay(), undefined);
    assert.equal(pi.input("\r"), false);
    vi.advanceTimersByTime(1000);
    assert.equal(pi.input("\r"), true);
  } finally {
    vi.useRealTimers();
  }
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

test("the renderer starts while the model writes its call, but not for calls that are only drawn", async () => {
  const pi = await load();
  const writing = (name: string) =>
    pi.events.get("message_update")!(
      {
        message: { role: "assistant", content: [{ type: "toolCall", name }] },
        assistantMessageEvent: { type: "toolcall_start", contentIndex: 0 },
      },
      pi.ctx,
    );
  writing("bash");
  const call = { executionStarted: false, isPartial: true, expanded: false, args: {} };
  pi.tools.get("tgk_show").renderCall({}, pi.theme, call);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(pi.requests(), []);
  writing("tgk_show");
  await until(() => pi.requests().some((request) => request.op === "theme"));
  assert.ok(pi.requests().every((request) => request.op !== "open"));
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

test("closing a view leaves full screen, and it stays closed in a resumed session", async () => {
  const pi = await load();
  const args = { chart: {}, title: "Speed" };
  const result = await pi.show(args);
  const card = pi.draw(result, args);
  card.handleMouse!(click);
  assert.ok(pi.overlay());
  const { view } = result.details;
  await pi.tools.get("tgk_close").execute("id", { view }, undefined, undefined, pi.ctx);
  assert.equal(pi.overlay(), undefined);
  assert.match(card.render(100).join("\n"), /^ ◆ Chart · Speed +closed$/);
  // Leaving full screen is done only after a few microtasks.
  await setImmediate();
  card.handleMouse!(click);
  assert.equal(pi.overlay(), undefined);
  await pi.events.get("session_shutdown")!({ reason: "reload" });
  const again = await load({ directory: pi.directory, entries: pi.entries });
  assert.match(again.draw(result, args).render(100).join("\n"), /^ ◆ Chart · Speed +closed$/);
});

test("/tgk close asks which view, and closes one in a reply", async () => {
  const pi = await load();
  const run = () => pi.commands.get("tgk").handler("close", pi.ctx);
  await run();
  assert.match(pi.notices.at(-1)!, /no views/);
  pi.reply(CHART);
  await until(() => pi.requests().some(({ op }) => op === "ack"));
  const inReply = lastOpened(pi.requests());
  const shown = (await pi.show({ chart: {} })).details.view;
  pi.ctx.ui.select = async (_title, options) => options.find((option) => option.includes(inReply))!;
  const before = pi.refreshes();
  await run();
  await until(() => pi.refreshes() > before);
  assert.match(pi.reply(CHART), /^`◆ Chart · Speed +closed`$/);
  // With one left, there is nothing to ask.
  pi.ctx.ui.select = async () => assert.fail("asked");
  await run();
  assert.match(pi.notices.at(-1)!, new RegExp(`closed \\(view ${shown}\\)`));
  assert.equal(pi.requests().filter(({ op }) => op === "open").length, 2);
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

const CHART = '```echarts\n{"title":{"text":"Speed"},"series":[]}\n```';
const lastOpened = (requests: Array<{ op: string; view: string }>) =>
  requests.findLast(({ op }) => op === "open")!.view;
const drawnRows = (markdown: string) =>
  new Markdown(markdown, 1, 0, {
    code: (text: string) => text,
    codeBlock: (text: string) => text,
    codeBlockBorder: (text: string) => text,
  } as never).render(100);

test("a chart in a reply is drawn between its paragraphs, once its block is complete", async () => {
  const pi = await load();
  const streaming = { isStreaming: true };
  const half = pi.reply('Before\n```echarts\n{"title":', streaming);
  assert.match(half, /^Before\n\n`◆ preparing a view…`$/);
  // The closing fence may still be growing.
  assert.match(pi.reply(CHART, streaming), /preparing/);
  assert.equal(pi.requests().filter(({ op }) => op === "open").length, 0);
  const reply = `Before\n${CHART}\nAfter`;
  pi.reply(reply, streaming);
  await until(() => pi.requests().some(({ op }) => op === "ack"));
  const lines = drawnRows(pi.reply(reply));
  assert.ok(lines.every((line) => visibleWidth(line) <= 100));
  const pictures = lines.filter((line) => line.includes("\u{10EEEE}"));
  assert.ok(pictures.length > 5);
  assert.equal(pictures[0]!.split("\u{10EEEE}").length - 1, 98);
  assert.match(lines[2]!, /◆ Chart · Speed/);
  assert.match(lines[0]!, /^ Before/);
  assert.match(lines.at(-1)!, /^ After/);
  assert.equal(lines.at(-2)!.trim(), "");
  // Drawn many times, but opened once.
  assert.equal(pi.requests().filter(({ op }) => op === "open").length, 1);
});

test("a chart in a reply takes its final form at once, so the transcript is drawn only once", async () => {
  const pi = await load();
  const acks = () => pi.requests().filter(({ op }) => op === "ack").length;
  // The first one may be wrong: only the renderer knows the size of a cell.
  pi.reply(CHART);
  await until(() => acks() === 1 && pi.refreshes() === 1);
  const second = CHART.replace("Speed", "Size");
  const first = pi.reply(second);
  assert.match(first, /to expand/);
  await until(() => acks() === 2);
  const change = { view: lastOpened(pi.requests()), option: {} };
  await pi.tools.get("tgk_update").execute("id", change, undefined, undefined, pi.ctx);
  assert.equal(pi.reply(second), first);
  assert.equal(pi.refreshes(), 1);
});

test("a reply that has left the transcript stops asking for redraws", async () => {
  const pi = await load();
  pi.reply(CHART);
  await until(() => pi.refreshes() === 1);
  const view = lastOpened(pi.requests());
  const update = () =>
    pi.tools.get("tgk_update").execute("id", { view, option: {} }, undefined, undefined, pi.ctx);
  // Nothing draws it again from here on, though it would look different.
  pi.theme.fg = (_color: string, text: string) => `<${text}>`;
  await update();
  // Nothing happening has no event to wait for, and a redraw is put off for 50 ms.
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(pi.refreshes(), 1);
});

test("a file in a reply stays one view as it changes, and stays closed", async () => {
  const pi = await load();
  const block = '```tgk\n{"image":"plot.png"}\n```';
  const opened = () =>
    pi
      .requests()
      .filter(({ op }) => op === "open")
      .map(({ view }) => view);
  writeFileSync(join(pi.directory, "plot.png"), "one");
  pi.reply(block);
  await until(() => opened().length === 1);
  writeFileSync(join(pi.directory, "plot.png"), "another");
  pi.reply(block);
  await until(() => opened().length === 2);
  assert.equal(new Set(opened()).size, 1);
  await pi.commands.get("tgk").handler("close", pi.ctx);
  writeFileSync(join(pi.directory, "plot.png"), "a third");
  assert.match(pi.reply(block), /closed`$/);
});

test("a reply says so when its view can't be started from it", async () => {
  const pi = await load({ config: { tgPath: "/nope" } });
  const saved = { messageId: "m1" };
  assert.match(pi.reply(CHART, saved), /to load/);
  void pi.commands.get("tgk").handler("open", pi.ctx);
  await until(() => pi.refreshes() === 1);
  pi.overlay()!.done();
  assert.match(pi.reply(CHART, saved), /✗ The "tgPath" setting/);
});

test("a resumed reply shows its saved picture and runs only when opened", async () => {
  const pi = await load();
  const saved = { messageId: "m1" };
  pi.reply(CHART);
  await until(() => pi.requests().some(({ op }) => op === "ack"));
  await pi.events.get("session_shutdown")!({ reason: "reload" });
  const opened = () => pi.requests().filter(({ op }) => op === "open").length;
  assert.equal(opened(), 1);
  const again = await load({ directory: pi.directory });
  assert.match(again.reply(CHART, saved), /Chart · Speed.*ctrl\+alt\+g to load/);
  assert.match(again.reply(CHART, saved), /\u{10EEEE}/u);
  await until(() => again.written.some((data) => data.includes("\x1b_Ga=T")));
  assert.equal(opened(), 1);
  // One whose picture is gone has only its title.
  const other = '```echarts\n{"series":[1]}\n```';
  assert.match(again.reply(other, saved), /^`◆ Chart +ctrl\+alt\+g to load`$/);
});

test("blocks that can't be drawn stay readable and say why", async () => {
  const pi = await load();
  assert.match(pi.reply("```tgk\n{oops\n```"), /^```tgk\n{oops\n```\n\n`✗ .*JSON/);
  assert.match(pi.reply('```tgk\n{"svg":5}\n```'), /✗ A tgk block must hold/);
  const fatal = '```echarts\n{"fake":"fatal"}\n```';
  await until(() => pi.reply(fatal).includes("✗ bad"));
  assert.ok(pi.reply(fatal).startsWith(fatal));
  assert.doesNotMatch(pi.reply(fatal), /\x1b/);
  for (const other of ["```json\n{}\n```", "text ```echarts text", "```echarts\n{}"]) {
    assert.equal(pi.reply(other), other);
  }
});

test("replies never show what needs approval, and stay as written without graphics", async () => {
  const remote = '```tgk\n{"url":"https://example.com"}\n```';
  const pi = await load();
  assert.equal(pi.reply(remote), remote);
  await close!();
  const strict = await load({ config: { confirm: "always" } });
  assert.equal(strict.reply(CHART), CHART);
  await close!();
  const plain = await load({ term: "WezTerm" });
  assert.equal(plain.reply(CHART), CHART);
  const rules = async (from: typeof pi) => {
    const systemPromptOptions = { toolGuidelines: { tgk_show: ["a"] } };
    await from.events.get("before_agent_start")!({ systemPromptOptions });
    return systemPromptOptions.toolGuidelines.tgk_show.length;
  };
  assert.deepEqual([await rules(pi), await rules(strict), await rules(plain)], [2, 1, 1]);
});

test("blocks left for approval are drawn once the user stops being asked", async () => {
  const pi = await load({ config: { confirm: "always" } });
  assert.equal(pi.reply(CHART), CHART);
  await pi.show({ chart: {} });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(pi.refreshes(), 0, "a plain Show settles nothing for the others");
  pi.ctx.ui.select = async (_title, options) => options[1]!;
  await pi.show({ chart: {} });
  await until(() => pi.refreshes() === 1);
  assert.match(pi.reply(CHART), /\u{10EEEE}/u);
});

test("the model hears once of errors that came after its answer", async () => {
  const pi = await load();
  const args = { html: "<p>x</p>", title: "Form" };
  const result = await pi.show(args);
  assert.equal(await pi.news(), undefined);
  pi.draw(result, args).handleMouse!(click);
  const { component } = pi.overlay()!;
  await until(() => component.render(100).at(-1)!.includes("Name?"));
  component.handleInput!("\r");
  component.handleInput!("x");
  await until(() => component.render(100).at(-1)!.includes("trouble"));
  const turn = (toolResults: unknown[]) =>
    pi.events.get("turn_end")!({ outcome: "completed", toolResults, entries: ["before"] });
  // The model has stopped, so there is nobody to tell until the next prompt.
  assert.equal(turn([]), undefined);
  const { entries } = turn([{}]);
  assert.equal(entries[0], "before");
  assert.match(
    entries[1].content,
    new RegExp(`HTML "Form" \\(view ${result.details.view}\\): late`),
  );
  assert.doesNotMatch(entries[1].content, /\x1b/);
  assert.equal(entries[1].display, false);
  component.handleInput!("x");
  await until(() => pi.requests().filter(({ op }) => op === "key").length === 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await pi.news(), undefined, "the same error again is no news");
});

test("the model hears of charts in its replies that fail, but not of older ones or the user's own", async () => {
  const pi = await load();
  pi.reply("```tgk\n{oops\n```");
  pi.reply("```tgk\n{oops\n```");
  pi.reply("```tgk\n{older\n```", { messageId: "m1" });
  pi.reply('```echarts\n{"title":{"text":"Speed"},"fake":"fatal"}\n```');
  writeFileSync(join(pi.directory, "mine.html"), "x");
  await pi.commands.get("tgk").handler("mine.html", pi.ctx);
  let news = "";
  await until(() => {
    void pi.news().then((more) => (news += more ?? ""));
    return news.includes("Speed");
  });
  assert.equal(news.match(/wasn't drawn: .*JSON/g)?.length, 1);
  assert.match(news, /Chart "Speed" \(view r[0-9a-f]+\): bad +\[2Joption/);
  assert.doesNotMatch(news, /mine/);
});

test("the model hears that the renderer died before a view in its reply was up", async () => {
  const pi = await load();
  pi.reply('```tgk\n{"url":"http://localhost/crash"}\n```');
  let news: string | undefined;
  await until(() => {
    void pi.news().then((more) => (news ??= more));
    return news !== undefined;
  });
  assert.match(news!, /Page "localhost" \(view r[0-9a-f]+\): The tgk renderer exited with code 3/);
  assert.equal(await pi.news(), undefined);
});

test("other extensions hear what the user does in a full-screen view, and nothing it makes up", async () => {
  const pi = await load();
  const args = { html: "<button>acts</button>", title: "Pick" };
  const result = await pi.show(args);
  pi.draw(result, args).handleMouse!(click);
  pi.overlay()!.component.handleMouse!(at("press", 10, 11));
  await until(() => pi.emitted.length > 0);
  assert.deepEqual(pi.emitted, [
    [
      "tgk:action",
      { view: result.details.view, kind: "html", title: "Pick", data: { picked: "b" } },
    ],
  ]);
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
    tgk({ registerTool: t => tools.set(t.name, t), registerCommand: no, registerShortcut: no, registerEntryRenderer: no, registerMarkdownTransformer: no, on: (n, h) => events.set(n, h) })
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

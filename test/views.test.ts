import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test, vi } from "vite-plus/test";
import type { TUI } from "@earendil-works/pi-tui";
import { Card } from "../src/card.ts";
import { placeholderRows } from "../src/kitty.ts";
import { Renderer } from "../src/renderer.ts";
import { Screen } from "../src/screen.ts";
import { type ShowInput, wantedFrom } from "../src/specs.ts";
import { attachLooks, close, type Host, lateErrors, show, update } from "../src/tools.ts";
import { Views } from "../src/views.ts";

const FAKE = join(import.meta.dirname, "fixtures", "fake-tg.mjs");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  delete process.env.FAKE_TG;
  delete process.env.FAKE_TG_LOG;
});

function setup({ draws = true, liveViews = 6, mode = "png" as "png" | "shm" } = {}) {
  const cacheDirectory = mkdtempSync(join(tmpdir(), "pi-tgk-"));
  const log = join(cacheDirectory, "requests");
  process.env.FAKE_TG_LOG = log;
  const written: string[] = [];
  let listener: (data: string) => unknown = () => {};
  const tui = {
    mode: "fullscreen",
    terminal: {
      rows: 40,
      columns: 100,
      kittyProtocolActive: true,
      write: (data: string) => written.push(data),
    },
    requestRender() {},
  };
  const screen = new Screen();
  screen.graphics = { ...screen.graphics, mode: draws ? mode : "none" };
  screen.attach(tui as unknown as TUI, (added) => {
    listener = added;
    return () => {};
  });
  const views = new Views({
    screen,
    cacheDirectory,
    liveViews,
    idleMinutes: 10,
    locate: async () => FAKE,
    theme: () => ({ scheme: "dark", background: null, motion: true }),
    copy: () => {},
  });
  cleanups.push(async () => {
    await views.stop();
    rmSync(cacheDirectory, { recursive: true, force: true });
  });
  const host: Host = {
    views,
    cacheDirectory,
    confirm: "never",
    approved: false,
    canDraw: () => screen.canDraw,
    onApproved: () => {},
    uncovered: async () => {},
    dismiss: () => {},
    onClosed: () => {},
    progress: new Set(),
  };
  const requests = () =>
    !existsSync(log)
      ? []
      : readFileSync(log, "utf8")
          .split("\n")
          // What follows the last line break is empty, or a line that is still being written.
          .slice(0, -1)
          .map((line) => JSON.parse(line));
  /** What the terminal sends. */
  const input = (data: string) => listener(data);
  return { views, screen, tui, written, host, requests, input };
}

const tuiContext = { cwd: "/w", mode: "tui", hasUI: true } as never;
const printContext = { cwd: "/w", mode: "print", hasUI: false } as never;
const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as never;
const showView = async (host: Host, input: ShowInput, context = tuiContext) =>
  host.views.get((await show(host, input, undefined, undefined, context)).details.view!)!;
const showChart = ({ host }: { views: Views; host: Host }) => showView(host, { chart: {} });
const until = async (done: () => boolean) => {
  for (let tries = 0; !done(); tries += 1) {
    assert.ok(tries < 200, "timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("showing a chart draws it and acknowledges the frame", async () => {
  const { views, written, host, requests } = setup();
  const result = await show(host, { chart: { series: [] } }, undefined, undefined, tuiContext);
  const view = views.get(result.details.view!)!;
  assert.match((result.content[0] as { text: string }).text, /Shown inline/);
  assert.equal(view.status, "live");
  assert.ok(written[0]!.includes(`i=${view.images.inline}`));
  await until(() => requests().some((request) => request.op === "ack"));
  assert.deepEqual(
    requests().find((request) => request.op === "ack"),
    { op: "ack", view: view.id, frame: 1, shown: true, credit: true },
  );
});

test("a frame counts as shown only once the terminal has read it", async () => {
  const { host, written, requests, input } = setup({ mode: "shm" });
  const showing = show(host, { chart: {} }, undefined, undefined, tuiContext);
  await until(() => written.includes("\x1b[5n"));
  // Long enough for the renderer, a process of its own, to have heard of it.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const acks = () => requests().filter(({ op }) => op === "ack");
  assert.deepEqual(acks(), []);
  input("\x1b[0n");
  await until(() => acks().length === 1);
  assert.equal(acks()[0].shown, true);
  await showing;
});

test("a view is stopped only once the terminal has its last picture", async () => {
  const { views, host, requests, written, input } = setup({ mode: "shm" });
  const showing = show(host, { chart: {} }, undefined, undefined, tuiContext);
  await until(() => written.includes("\x1b[5n"));
  const [view] = views.list();
  views.freeze(view!);
  input("\x1b[0n");
  await showing.catch(() => undefined);
  await until(() => requests().some(({ op }) => op === "freeze"));
  const ops = requests().map(({ op }) => op);
  assert.ok(ops.indexOf("ack") < ops.indexOf("freeze"), ops.join(" "));
  assert.equal(view!.open, false);
});

test("a view opened while the renderer waits to stop is stopped too, and can run again", async () => {
  const { views, host, requests, written, input } = setup({ mode: "shm" });
  const asked = () => written.filter((data) => data === "\x1b[5n").length;
  const showing = show(host, { chart: {} }, undefined, undefined, tuiContext);
  await until(() => asked() === 1);
  const [view] = views.list();
  let stopped = false;
  const stopping = views.stop().then(() => {
    stopped = true;
  });
  await views.run(view!);
  assert.deepEqual([view!.open, stopped], [true, false]);
  input("\x1b[0n");
  await until(() => {
    input("\x1b[0n");
    return stopped;
  });
  await Promise.all([stopping, showing]);
  assert.deepEqual([view!.open, view!.status, views.renderer.running], [false, "still", false]);
  const opens = () => requests().filter(({ op }) => op === "open").length;
  const before = opens();
  await views.run(view!);
  await until(() => opens() === before + 1);
  await until(() => {
    input("\x1b[0n");
    return view!.ready;
  });
});

test("look goes to the model without becoming part of the drawn result", async () => {
  const { host } = setup();
  const { content, details } = await show(
    host,
    { chart: {}, look: true },
    undefined,
    undefined,
    tuiContext,
  );
  assert.deepEqual(
    content.map((block) => block.type),
    ["text"],
  );
  const messages = [{ role: "toolResult", toolName: "tgk_show", content, details }];
  assert.equal(await attachLooks(messages), true);
  assert.deepEqual(
    (messages[0]!.content as Array<{ type: string }>).map((block) => block.type),
    ["text", "image"],
  );
  assert.equal(content.length, 1);
});

test("without a terminal, look returns the picture directly", async () => {
  const { host } = setup({ draws: false });
  const { content } = await show(
    host,
    { chart: {}, look: true },
    undefined,
    undefined,
    printContext,
  );
  assert.deepEqual(
    content.map((block) => block.type),
    ["text", "image"],
  );
  assert.match((content[0] as { text: string }).text, /Saved as .*\.png/);
});

test("failures and page errors reach the model", async () => {
  const { host, views } = setup();
  await assert.rejects(
    show(host, { image: "missing.png" }, undefined, undefined, tuiContext),
    /Couldn't show the Image: No such file/,
  );
  // It has no card, so /tgk open and the shortcut must not offer it.
  assert.deepEqual(views.list(), []);
  const { content } = await show(
    host,
    { html: "<script>throw 1</script>" },
    undefined,
    undefined,
    tuiContext,
  );
  assert.match((content[0] as { text: string }).text, /Errors reported while rendering:\n- boom/);
});

test("the latest error is kept until the page loads again", async () => {
  const { views, host } = setup();
  const result = await show(
    host,
    { html: "<script>throw 1</script>" },
    undefined,
    undefined,
    tuiContext,
  );
  const view = views.get(result.details.view!)!;
  assert.equal(view.problems, 1);
  await update(host, { view: view.id, reload: true }, undefined, tuiContext);
  assert.equal(view.problems, 0);
});

test("updates check the kind of view", async () => {
  const { host, requests } = setup();
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext);
  const view = details.view!;
  await assert.rejects(
    update(host, { view: "nope", reload: true }, undefined, tuiContext),
    /no view "nope"/,
  );
  await assert.rejects(update(host, { view }, undefined, tuiContext), /Nothing to update/);
  await assert.rejects(
    update(host, { view, reload: true }, undefined, tuiContext),
    /only work on pages/,
  );
  await update(host, { view, append: { seriesIndex: 0, data: [1] } }, undefined, tuiContext);
  assert.deepEqual(requests().find((request) => request.op === "update").update, {
    appendData: { seriesIndex: 0, data: [1] },
  });
});

test("closing a view removes its picture for good", async () => {
  const { views, screen, written, host, requests } = setup();
  const view = await showChart({ views, host });
  const card = new Card({ view, views, screen, theme, shortcut: "", onOpen() {} });
  assert.ok(card.render(80).length > 1);
  await close(host, { view: view.id });
  assert.ok(written.at(-1)!.includes(`a=d,d=I,i=${view.images.inline}`));
  const lines = card.render(80);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /Chart.* closed$/);
  assert.deepEqual(views.list(), []);
  await until(() => requests().some(({ op, view: id }) => op === "close" && id === view.id));
  await assert.rejects(
    update(host, { view: view.id, option: {} }, undefined, tuiContext),
    /was closed/,
  );
  await assert.rejects(close(host, { view: view.id }), /was closed/);
  await assert.rejects(close(host, { view: "nope" }), /no view "nope"/);
});

test("a view closed while it starts or draws stays closed", async () => {
  const { views, host, requests } = setup();
  const starting = views.restore("a", wantedFrom({ chart: {} }, "/w"), undefined);
  const run = views.run(starting);
  views.close("a");
  await assert.rejects(run, /It was closed/);
  views.fail(starting, new Error("late"));
  assert.equal(starting.status, "closed");
  assert.ok(!requests().some(({ op }) => op === "open"));

  // The stand-in renderer answers this one after it has been closed.
  const drawing = views.restore("b", wantedFrom({ chart: {} }, "/w"), undefined);
  await views.run(drawing);
  views.close("b");
  await until(() => requests().some(({ op, view }) => op === "ack" && view === "b"));
  assert.deepEqual([drawing.status, drawing.cells], ["closed", {}]);

  const showing = show(host, { chart: { fake: "slow" } }, undefined, undefined, tuiContext);
  await until(() => views.list()[0]?.status === "live");
  views.close(views.list()[0]!.id);
  await assert.rejects(showing, /It was closed/);
});

test("a view can be stopped with its last picture kept, and runs again when updated", async () => {
  const { views, host } = setup();
  const view = await showChart({ views, host });
  const { cells } = view;
  await close(host, { view: view.id, keep: true });
  assert.deepEqual([view.open, view.status, view.cells], [false, "still", cells]);
  await update(host, { view: view.id, option: {} }, undefined, tuiContext);
  assert.equal(view.open, true);
});

test("a view stopped while full screen first draws its picture in the transcript again", async () => {
  const { views, host, requests } = setup();
  const view = await showChart({ views, host });
  host.dismiss = (shown) => views.closeFull(shown);
  await views.openFull(view, { cols: 100, rows: 38 });
  await until(() => requests().filter(({ op }) => op === "ack").length === 2);
  await close(host, { view: view.id, keep: true });
  await until(() => requests().some(({ op }) => op === "freeze"));
  const ops = requests().map(({ op }) => op);
  assert.ok(
    ops.slice(ops.lastIndexOf("resize"), ops.indexOf("freeze")).includes("ack"),
    "stopped before the picture was there",
  );
});

test("the oldest views freeze past the limit, and images do not count", async () => {
  const { views, host } = setup({ liveViews: 2 });
  const ids: string[] = [];
  for (const input of [{ image: "a.png" }, { chart: {} }, { chart: {} }, { chart: {} }]) {
    ids.push((await show(host, input, undefined, undefined, tuiContext)).details.view!);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(
    ids.map((id) => views.get(id)!.open),
    [true, false, true, true],
  );
});

test("full screen uses its own image and leaves the inline one alone", async () => {
  const { views, written, host } = setup();
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext);
  const view = views.get(details.view!)!;
  const inline = view.cells.inline;
  written.length = 0;
  await views.openFull(view, { cols: 100, rows: 38 });
  await until(() => written.some((data) => data.includes(`i=${view.images.full}`)));
  assert.deepEqual(view.cells, { inline, full: { cols: 100, rows: 38 } });
  views.closeFull(view);
  assert.ok(written.at(-1)!.includes(`a=d,d=I,i=${view.images.full}`));
  await until(() => written.at(-1)!.includes(`i=${view.images.inline}`));
});

test("a restored view draws its saved picture, again after a mode switch, and runs only when asked", async () => {
  const { views, tui, written, host } = setup();
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext);
  await views.stop();
  const screen = new Screen();
  screen.graphics = { ...screen.graphics, mode: "png" };
  screen.attach(tui as unknown as TUI, () => () => {});
  const later = new Views({
    screen,
    cacheDirectory: host.cacheDirectory,
    liveViews: 6,
    idleMinutes: 10,
    locate: async () => assert.fail("started the renderer"),
    theme: () => ({ scheme: null, background: null, motion: true }),
    copy: () => {},
  });
  const view = later.restore(details.view!, wantedFrom({ chart: {} }, "/w"), details.cells);
  written.length = 0;
  later.ensureDrawn(view);
  later.ensureDrawn(view);
  await until(() => written.length === 1);
  tui.mode = "regular";
  later.ensureDrawn(view);
  await until(() => written.length === 2);
  assert.equal(view.status, "asleep");
});

test("renderer problems are explained, and it recovers", async () => {
  const { host, views } = setup();
  process.env.FAKE_TG = "broken";
  await assert.rejects(
    show(host, { chart: {} }, undefined, undefined, tuiContext),
    /exited with code 1: Error: no GPU today/,
  );
  process.env.FAKE_TG = "old";
  await assert.rejects(
    show(host, { chart: {} }, undefined, undefined, tuiContext),
    /protocol 1\.1, but pi-tgk needs 1\.3/,
  );
  delete process.env.FAKE_TG;
  await assert.rejects(
    show(host, { url: "crash" }, undefined, undefined, tuiContext),
    /exited with code 3/,
  );
  await show(host, { chart: {} }, undefined, undefined, tuiContext);
  assert.equal(views.renderer.running, true);
});

test("confirm asks, remembers, and refuses when nobody can answer", async () => {
  const { host } = setup();
  host.confirm = "remote";
  await assert.rejects(
    show(host, { url: "https://example.com" }, undefined, undefined, printContext),
    /approval/,
  );
  await show(host, { url: "http://localhost:3000" }, undefined, undefined, printContext);
  const answers = ["Don't show", "Show, and stop asking this session"];
  const asking = {
    cwd: "/w",
    mode: "tui",
    hasUI: true,
    ui: { select: async () => answers.shift() ?? assert.fail("asked again") },
  } as never;
  await assert.rejects(
    show(host, { url: "https://example.com" }, undefined, undefined, asking),
    /chose not to/,
  );
  await show(host, { url: "https://example.com" }, undefined, undefined, asking);
  await show(host, { url: "https://example.com" }, undefined, undefined, asking);
});

test("a frame that no longer fits is refused, then asked for again", async () => {
  const { views, written, host, requests } = setup();
  const { details } = await show(
    host,
    { chart: { fake: "wrong-frame" } },
    undefined,
    undefined,
    tuiContext,
  );
  await until(() => written.length === 1);
  const acks = requests()
    .filter((request) => request.op === "ack")
    .map(({ shown, credit }) => ({ shown, credit }));
  assert.deepEqual(acks[0], { shown: false, credit: false });
  const { cols, rows } = views.get(details.view!)!.cells.inline!;
  assert.ok(written[0]!.includes(`c=${cols},r=${rows},`));
});

test("a layout for a size nobody asked for is ignored", async () => {
  const { views, host } = setup();
  const { details } = await show(
    host,
    { chart: { fake: "late-layout" } },
    undefined,
    undefined,
    tuiContext,
  );
  assert.equal(details.cells!.cols, 98);
  assert.deepEqual(views.get(details.view!)!.cells.inline, details.cells);
});

test("a failed view gives its browser back", async () => {
  const { host, requests } = setup();
  await assert.rejects(
    show(host, { chart: { fake: "fatal" } }, undefined, undefined, tuiContext),
    /Couldn't show the Chart/,
  );
  await until(() => requests().some((request) => request.op === "freeze"));
});

test("aborting stops the wait, both while drawing and while starting", async () => {
  const { host, requests, views } = setup();
  await views.renderer.start();
  const drawing = new AbortController();
  const started = Date.now();
  const showing = show(host, { chart: { fake: "slow" } }, drawing.signal, undefined, tuiContext);
  await until(() => requests().some((request) => request.op === "open"));
  drawing.abort();
  const { content } = await showing;
  assert.match((content[0] as { text: string }).text, /still loading/);
  const stuck = new Views({
    screen: new Screen(),
    cacheDirectory: host.cacheDirectory,
    liveViews: 6,
    idleMinutes: 10,
    locate: () => new Promise(() => {}),
    theme: () => ({ scheme: null, background: null, motion: true }),
    copy: () => {},
  });
  const starting = new AbortController();
  setTimeout(() => starting.abort(), 50);
  await assert.rejects(
    show({ ...host, views: stuck }, { chart: {} }, starting.signal, undefined, tuiContext),
    /Cancelled/,
  );
  assert.ok(Date.now() - started < 6000);
});

test("parallel calls all finish before any view is frozen", async () => {
  const { views, host } = setup({ liveViews: 2 });
  const results = await Promise.all(
    [1, 2, 3, 4].map(() => show(host, { chart: {}, look: true }, undefined, undefined, tuiContext)),
  );
  assert.ok(
    results.every(({ details }) => details.look !== undefined && details.cells !== undefined),
  );
  assert.equal(views.list().filter((view) => view.open).length, 2);
});

test("a new renderer process is told about earlier updates", async () => {
  const { views, host, requests } = setup();
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext);
  await update(host, { view: details.view!, option: { title: {} } }, undefined, tuiContext);
  await views.stop();
  await views.run(views.get(details.view!)!);
  await until(() => requests().filter((request) => request.op === "update").length === 2);
  assert.deepEqual(
    requests()
      .map((request) => request.op)
      .filter((op) => op === "open" || op === "update"),
    ["open", "update", "open", "update"],
  );
});

test("an update that failed is not applied again by a retry", async () => {
  const { host, requests } = setup();
  const attempt = async (fake: string, error: RegExp) => {
    const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext);
    const change = (option: object) =>
      update(host, { view: details.view!, option }, undefined, tuiContext);
    await change({ n: 1 });
    await assert.rejects(change({ n: 2, fake }), error);
    await change({ n: 3 });
    const sent = () =>
      requests()
        .filter(({ view, op }) => view === details.view && ["open", "close", "update"].includes(op))
        .map(({ op, update }) => update?.n ?? op);
    await until(() => sent().at(-1) === 3);
    return sent();
  };
  assert.deepEqual(await attempt("crash", /exited with code 3/), ["open", 1, 2, "open", 1, 3]);
  // The renderer survives this one, along with its own record of the changes.
  assert.deepEqual(await attempt("fatal", /bad update/), ["open", 1, 2, "close", "open", 1, 3]);
});

test("an HTML view sent to a page stays there when it runs again", async () => {
  const { views, host, requests } = setup();
  const { details } = await show(
    host,
    { html: "<p>old</p>", zoom: 2 },
    undefined,
    undefined,
    tuiContext,
  );
  await update(host, { view: details.view!, url: "localhost:3000" }, undefined, tuiContext);
  const view = views.get(details.view!)!;
  views.freeze(view);
  await views.run(view);
  await until(() => requests().filter(({ op }) => op === "open").length === 2);
  assert.deepEqual(requests().findLast(({ op }) => op === "open").spec, {
    url: "localhost:3000",
    zoom: 2,
  });
});

test("cancelling skips the picture and any change not yet made", async () => {
  const { host, requests } = setup();
  const cancel = new AbortController();
  const showing = show(
    host,
    { chart: { fake: "slow" }, look: true },
    cancel.signal,
    undefined,
    tuiContext,
  );
  await until(() => requests().some(({ op }) => op === "open"));
  cancel.abort();
  const { details } = await showing;
  const again = new AbortController();
  const updating = update(host, { view: details.view!, option: {} }, again.signal, tuiContext);
  setTimeout(() => again.abort(), 20);
  await assert.rejects(updating, /Cancelled/);
  assert.ok(!requests().some(({ op }) => op === "snapshot" || op === "update"));
});

test("one parallel answer does not undo another", async () => {
  const { host } = setup();
  host.confirm = "always";
  const answers = ["Show, and stop asking this session", "Show"];
  const asking = {
    cwd: "/w",
    mode: "tui",
    hasUI: true,
    ui: { select: async () => answers.shift() },
  } as never;
  await Promise.all([1, 2].map(() => show(host, { chart: {} }, undefined, undefined, asking)));
  assert.equal(host.approved, true);
});

test("a view that runs again after a crash no longer reports it", async () => {
  const { views, host } = setup();
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext);
  await assert.rejects(show(host, { url: "crash" }, undefined, undefined, tuiContext), /exited/);
  const view = views.get(details.view!)!;
  assert.match(view.hover!, /exited with code 3/);
  await views.openFull(view, { cols: 100, rows: 38 });
  assert.equal(view.hover, undefined);
});

test("resizing does not count as using a view, and leaves full screen alone", async () => {
  const { views, host, requests } = setup();
  const ids: string[] = [];
  for (let count = 0; count < 2; count += 1) {
    ids.push((await show(host, { chart: {} }, undefined, undefined, tuiContext)).details.view!);
  }
  const [first, second] = ids.map((id) => views.get(id)!);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await update(host, { view: first!.id, option: {} }, undefined, tuiContext);
  await new Promise((resolve) => setTimeout(resolve, 5));
  views.fitInline(first!, 80);
  views.fitInline(second!, 80);
  await until(() => requests().filter(({ op }) => op === "resize").length === 2);
  assert.equal(views.list()[0], first);
  views.fitInline(first!, 60);
  await views.openFull(first!, { cols: 100, rows: 38 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(first!.sent, { cols: 100, rows: 38, place: "full" });
});

test("views behind full screen slow down and hold their frames until it closes", async () => {
  const { views, host, requests } = setup();
  const [full, covered] = [await showChart({ views, host }), await showChart({ views, host })];
  const sent = (id: string, op: string) =>
    requests().filter((request) => request.view === id && request.op === op);
  await until(() => sent(covered.id, "ack").length === 1);
  await views.openFull(full, { cols: 100, rows: 38 });
  // A new size makes the stand-in renderer send a frame.
  views.fitInline(covered, 80);
  await until(() => sent(covered.id, "ack").length === 2);
  assert.deepEqual(
    sent(covered.id, "ack").map(({ shown, credit }) => [shown, credit]),
    [
      [true, true],
      [true, false],
    ],
  );
  // A tool call made meanwhile still finishes.
  const added = await showChart({ views, host });
  assert.equal(added.settled, true);
  assert.equal(sent(added.id, "open")[0].activity, "background");
  assert.equal(sent(covered.id, "credit").length, 0);
  views.closeFull(full);
  await until(
    () => sent(covered.id, "credit").length === 1 && sent(added.id, "credit").length === 1,
  );
  assert.deepEqual(
    sent(covered.id, "activity").map(({ activity }) => activity),
    ["background", "visible"],
  );
  assert.equal(sent(added.id, "activity").at(-1).activity, "visible");
});

test("a view that froze behind full screen shows its latest picture afterwards", async () => {
  const { views, host, written, requests } = setup();
  const [full, covered] = [await showChart({ views, host }), await showChart({ views, host })];
  await views.openFull(full, { cols: 100, rows: 38 });
  views.fitInline(covered, 80);
  await until(() =>
    requests().some(
      ({ op, view, credit }) => op === "ack" && view === covered.id && credit === false,
    ),
  );
  views.freeze(covered);
  written.length = 0;
  views.ensureDrawn(covered);
  views.closeFull(full);
  views.ensureDrawn(covered);
  await until(() => written.some((data) => data.includes(`i=${covered.images.inline},`)));
});

test("a card keeps its title when a settled page changes its own", async () => {
  const { views, screen, host } = setup();
  const { details } = await show(
    host,
    { url: "localhost/ticking" },
    undefined,
    undefined,
    tuiContext,
  );
  const view = views.get(details.view!)!;
  const card = new Card({ view, views, screen, theme, shortcut: "", onOpen() {} });
  await until(() => view.page.title === "Inbox");
  const [before] = card.render(80);
  assert.match(before!, /Inbox/);
  await until(() => view.page.title === "(1) Inbox");
  assert.equal(card.render(80)[0], before);
});

test("a card counts errors, holding the count in regular mode until the view settles again", async () => {
  const { views, screen, tui, host } = setup();
  const { details } = await show(
    host,
    { html: "<script>throw 1</script>" },
    undefined,
    undefined,
    tuiContext,
  );
  const view = views.get(details.view!)!;
  const card = new Card({ view, views, screen, theme, shortcut: "", onOpen() {} });
  const heading = (width = 80) => card.render(width)[0]!;
  assert.match(heading(), /1 error · click to expand$/);
  assert.match(heading(30), /1 error$/);
  view.problems = 2;
  assert.match(heading(), /2 errors · /);
  tui.mode = "regular";
  assert.match(heading(), /1 error · /);
  tui.mode = "fullscreen";
  view.problems = 500;
  assert.match(heading(), /99\+ errors · /);
  await update(host, { view: view.id, reload: true }, undefined, tuiContext);
  assert.doesNotMatch(heading(), /error/);
  tui.mode = "regular";
  assert.doesNotMatch(heading(), /error/);
});

test("a card offers to expand an image only if it was scaled down", async () => {
  const { views, screen, host } = setup();
  for (const [image, offered] of [
    ["large.png", true],
    ["small.png", false],
  ] as const) {
    const { details } = await show(host, { image }, undefined, undefined, tuiContext);
    const view = views.get(details.view!)!;
    const card = new Card({ view, views, screen, theme, shortcut: "", onOpen() {} });
    assert.equal(card.render(80)[0]!.includes("click to expand"), offered, image);
    await views.openFull(view, { cols: 100, rows: 38 });
    await until(() => view.shown !== undefined);
    assert.equal(view.shown!.width, offered ? 1000 : 50);
    views.closeFull(view);
    assert.equal(view.shrunk, offered);
  }
});

test("running out of file descriptors is an error, not a crash", () => {
  const script = `
    import { openSync, writeSync } from 'node:fs'
    import { Renderer } from ${JSON.stringify(join(import.meta.dirname, "../src/renderer.ts"))}
    const no = () => {}
    const locate = async () => { try { for (;;) openSync('/dev/null') } catch { return process.execPath } }
    const renderer = new Renderer({ locate, cacheDirectory: '/tmp', onReady: no, onEvent: no, onDown: no })
    // Not console.log: on macOS, opening stdout takes a file descriptor.
    await renderer.start().catch(error => writeSync(1, error.message + ' ' + renderer.running))`;
  const limited = 'ulimit -n 64; exec "$0" --input-type=module -e "$1"';
  const out = execFileSync("sh", ["-c", limited, process.execPath, script], {
    encoding: "utf8",
    timeout: 8000,
  });
  assert.match(out, /Couldn't start .*EMFILE false/);
});

test("the renderer gives its memory back, unless the user has set that up", async () => {
  const thresholds: unknown[] = [];
  const cacheDirectory = mkdtempSync(join(tmpdir(), "pi-tgk-"));
  for (const own of [undefined, "5"]) {
    vi.stubEnv("MALLOC_MMAP_THRESHOLD_", own);
    const renderer = new Renderer({
      locate: async () => FAKE,
      cacheDirectory,
      onReady: ({ malloc }) => thresholds.push(malloc),
      onEvent: () => {},
      onDown: () => {},
    });
    await renderer.start();
    await renderer.stop();
  }
  vi.unstubAllEnvs();
  rmSync(cacheDirectory, { recursive: true, force: true });
  assert.deepEqual(thresholds, ["1048576", "5"]);
});

test("a start after a stop is not cancelled by it", async () => {
  const { views } = setup();
  const first = views.renderer.start();
  const stopped = views.stop();
  const second = views.renderer.start();
  await assert.rejects(first, /stopped/);
  await Promise.all([stopped, second]);
  assert.equal(views.renderer.running, true);
});

test("a view scrolled away slows down and holds its frames until it is back", async () => {
  const { views, host, tui, requests } = setup();
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext);
  const view = views.get(details.view!)!;
  let lines: string[] = [];
  Object.assign(tui, { getScreenLines: () => lines });
  const sent = (wanted: string) => requests().filter(({ op }) => op === wanted);
  const activities = () => sent("activity").map(({ activity }) => activity);
  await until(() => sent("ack").length === 1);
  views.track();
  assert.equal(view.activity, "visible");
  views.track(Date.now() + 1500);
  await until(() => activities().at(-1) === "background");
  // A new size makes the stand-in renderer send a frame.
  views.fitInline(view, 80);
  await until(() => sent("ack").length === 2);
  assert.equal(sent("ack")[1].credit, false);
  const credits = sent("credit").length;
  // One row is enough.
  lines = ["text", placeholderRows(view.images.inline, { cols: 9, rows: 3 })[2]!];
  views.track();
  await until(() => sent("credit").length === credits + 1);
  assert.equal(activities().at(-1), "visible");
});

test("a view out of sight when the renderer stops still shows its latest picture afterwards", async () => {
  const { views, host, tui, written, requests } = setup();
  const view = await showChart({ views, host });
  Object.assign(tui, { getScreenLines: () => [] });
  await until(() => requests().some(({ op }) => op === "ack"));
  views.track(Date.now() + 1500);
  views.fitInline(view, 80);
  await until(() => requests().some(({ op, credit }) => op === "ack" && credit === false));
  await views.stop();
  written.length = 0;
  views.ensureDrawn(view);
  await until(() => written.some((data) => data.includes(`i=${view.images.inline},`)));
});

test("a saved full-screen picture isn't taken for the one in the transcript", () => {
  const { views, host } = setup();
  for (const size of ["98x19", "100x38"]) {
    writeFileSync(join(host.cacheDirectory, `r1-${size}.png`), "");
  }
  assert.deepEqual(views.posterCells("r1", 120), { cols: 98, rows: 19 });
  assert.equal(views.posterCells("r1", 60), undefined);
});

test("the error count follows a page that reloads itself", async () => {
  const { views, host } = setup();
  const html = "<script>throw 1</script> reloads itself";
  const { details } = await show(host, { html }, undefined, undefined, tuiContext);
  const view = views.get(details.view!)!;
  await until(() => view.page.loading === false);
  assert.deepEqual([view.problems, view.settledProblems], [0, 0]);
});

test("a chart on the screen stays live however long it's watched, and freezes once it isn't", async () => {
  for (const mode of ["fullscreen", "regular"]) {
    const { views, host, tui } = setup();
    tui.mode = mode;
    const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext);
    const view = views.get(details.view!)!;
    const rows = placeholderRows(view.images.inline, { cols: 9, rows: 3 });
    let previousLines = [...rows, "text"];
    Object.assign(
      tui,
      mode === "regular"
        ? { captureRenderState: () => ({ previousLines, previousViewportTop: 2 }) }
        : { getScreenLines: () => previousLines },
    );
    const later = Date.now() + 60 * 60_000;
    views.track(later);
    views.sweep(later);
    assert.equal(view.open, true, mode);
    previousLines = [...(mode === "regular" ? rows.slice(0, 2) : []), "text", "text"];
    views.track(later + 5000);
    // In regular mode the user may have scrolled back to it, so it isn't slowed down.
    assert.equal(view.activity, mode === "regular" ? "visible" : "background");
    views.sweep(later + 9 * 60_000);
    assert.equal(view.open, true, mode);
    views.sweep(later + 11 * 60_000);
    assert.equal(view.open, false, mode);
  }
});

test("views out of sight freeze before one that is being watched", async () => {
  const { views, host, tui } = setup({ liveViews: 2 });
  let lines: string[] = [];
  Object.assign(tui, { getScreenLines: () => lines });
  const watched = await showChart({ views, host });
  lines = placeholderRows(watched.images.inline, { cols: 9, rows: 3 });
  watched.usedAt -= 1000;
  const other = await showChart({ views, host });
  views.track();
  await showChart({ views, host });
  assert.deepEqual([watched.open, other.open], [true, false]);
});

test("views left alone freeze, but pages and feeds stay live", async () => {
  const { views, host } = setup();
  const open: string[] = [];
  for (const input of [{ chart: {} }, { chart: {}, feed: "x.jsonl" }, { url: "localhost:3000" }]) {
    open.push((await show(host, input, undefined, undefined, tuiContext)).details.view!);
  }
  const live = () => open.map((id) => views.get(id)!.open);
  views.sweep(Date.now() + 9 * 60_000);
  assert.deepEqual(live(), [true, true, true]);
  views.sweep(Date.now() + 11 * 60_000);
  assert.deepEqual(live(), [false, true, true]);
});

const textOf = ({ content }: { content: unknown[] }) => (content[0] as { text: string }).text;

test("a tool call doesn't wait for a chart's entry animation, unless it wants to look", async () => {
  const { views, host } = setup();
  const chart = { fake: "animated" };
  const result = await show(host, { chart }, undefined, undefined, tuiContext);
  assert.match(textOf(result), /^Shown inline/);
  assert.doesNotMatch(textOf(result), /late/);
  const view = views.get(result.details.view!)!;
  assert.deepEqual([view.ready, view.settled], [true, false]);
  await until(() => view.settled);
  assert.equal(view.settledProblems, 1, "the card still counts what comes later");

  const looked = await show(host, { chart, look: true }, undefined, undefined, tuiContext);
  assert.match(textOf(looked), /- late/);
});

test("a change to a chart that never stops moving is answered even if nobody sees it", async () => {
  for (const draws of [true, false]) {
    const { views, host, tui, requests } = setup({ draws });
    Object.assign(tui, { getScreenLines: () => [] });
    const chart = { fake: "endless" };
    const { details } = await show(host, { chart }, undefined, undefined, tuiContext);
    views.track(Date.now() + 1500);
    const held = () => requests().findLast(({ op }) => op === "ack")?.credit === false;
    await until(held);
    const from = Date.now();
    const input = { view: details.view!, option: {} };
    assert.match(textOf(await update(host, input, undefined, tuiContext)), /^(Updated|Rendered)/);
    assert.ok(Date.now() - from < 2000);
    // It goes back to waiting.
    await until(held);
  }
});

test("the model hears of errors in HTML, but not in a remote page it led to", async () => {
  const { views, host } = setup();
  for (const [url, heard] of [
    ["https://example.com/", false],
    ["about:srcdoc", true],
  ] as const) {
    const view = await showView(host, { html: "x" });
    view.page.url = url;
    views.input(view, { op: "key", key: "x" });
    await until(() => view.problems === 1);
    assert.equal(lateErrors(host)?.includes(view.id) ?? false, heard, url);
  }
});

test("a failed replacement doesn't make old errors news again", async () => {
  const { views, host } = setup();
  const html = "<script>throw 1</script> says it loads";
  const shown = await show(host, { html }, undefined, undefined, tuiContext);
  assert.match(textOf(shown), /boom/);
  const view = views.get(shown.details.view!)!;
  await assert.rejects(
    update(host, { view: view.id, image: "missing.png" }, undefined, tuiContext),
    /did before/,
  );
  await until(() => view.problems === 1);
  assert.equal(lateErrors(host), undefined);
  // After a reload it is news: whoever changed the page may have meant to fix it.
  await views.change(view, () => views.reload(view));
  views.input(view, { op: "key", key: "x" });
  await until(() => view.problems === 1);
  assert.match(lateErrors(host)!, /trouble/);
});

test("an update is answered with the frame that shows it", async () => {
  const { views, host } = setup();
  const view = await showChart({ views, host });
  const input = { view: view.id, option: { fake: "animated" } };
  assert.match(textOf(await update(host, input, undefined, tuiContext)), /^Updated inline/);
  assert.deepEqual([view.ready, view.settled], [true, false]);
});

test("a page that never stops moving counts as shown, and keeps its title from then on", async () => {
  const { views, host, screen } = setup();
  const from = Date.now();
  const html = "<title>Moving</title>moving";
  const result = await show(host, { html }, undefined, undefined, tuiContext);
  assert.match(textOf(result), /^Shown inline/);
  assert.ok(Date.now() - from < 4000);
  const view = views.get(result.details.view!)!;
  assert.equal(view.settled, false);
  const card = new Card({ view, views, screen, theme, shortcut: "", onOpen: () => {} });
  card.render(60);
  assert.equal(view.caption, "Moving");
});

test("a chart isn't frozen halfway through its entry animation", async () => {
  const { views, host } = setup({ liveViews: 1 });
  const chart = { fake: "animated" };
  const ids: string[] = [];
  for (let shown = 0; shown < 2; shown += 1) {
    ids.push((await show(host, { chart }, undefined, undefined, tuiContext)).details.view!);
  }
  const live = () => ids.map((id) => views.get(id)!.open);
  assert.deepEqual(live(), [true, true]);
  await until(() => views.get(ids[1]!)!.settled);
  assert.deepEqual(live(), [false, true]);
});

/** A directory for files that views show, and a context to show them from. */
const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-tgk-cwd-"));
  cleanups.push(async () => rmSync(cwd, { recursive: true, force: true }));
  return {
    path: (name: string) => join(cwd, name),
    write: (name: string, text: string) => writeFileSync(join(cwd, name), text),
    remove: (name: string) => rmSync(join(cwd, name)),
    ctx: { cwd, mode: "tui", hasUI: true } as never,
  };
};
/** Long enough after any change for the file to have been left alone. */
const later = () => Date.now() + 1000;

test("the model can look at a view without changing it", async () => {
  const { host, requests } = setup();
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext);
  const look = { view: details.view!, look: true };
  const result = await update(host, look, undefined, tuiContext);
  assert.match(textOf(result), /^Shown inline/);
  assert.ok(result.details.look);
  const ops = requests().map(({ op }) => op);
  assert.deepEqual([ops.includes("update"), ops.includes("snapshot")], [false, true]);
});

test("looking at a view that never finishes loading waits for it only once", async () => {
  const { views, host } = setup();
  const view = await showChart({ views, host });
  const settle = vi
    .spyOn(views, "settle")
    .mockResolvedValue({ ready: false, failed: undefined, errors: [] });
  const result = await update(host, { view: view.id, look: true }, undefined, tuiContext);
  assert.match(textOf(result), /still loading/);
  assert.equal(settle.mock.calls.length, 1);
});

test("files on a drive that doesn't answer are asked for once, not again and again", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const { views, host } = setup();
    const { write, ctx } = workspace();
    write("a.png", "1");
    write("b.png", "1");
    await showView(host, { image: "a.png" }, ctx);
    await showView(host, { image: "b.png" }, ctx);
    const { promise: stalled, resolve: answers } = Promise.withResolvers<boolean>();
    const refresh = vi.spyOn(views, "refresh").mockReturnValue(stalled);
    vi.advanceTimersByTime(5000);
    assert.equal(refresh.mock.calls.length, 1);
    answers(false);
    await until(() => refresh.mock.calls.length === 2);
    // Both have been looked at, so the next time starts over.
    await new Promise(setImmediate);
    vi.advanceTimersByTime(500);
    await until(() => refresh.mock.calls.length === 4);
  } finally {
    vi.useRealTimers();
  }
});

test("other content takes a view's place, and what was there comes back if it fails", async () => {
  const { views, host, requests } = setup();
  const view = await showChart({ views, host });
  const change = (input: object) =>
    update(host, { view: view.id, ...input }, undefined, tuiContext);
  const opened = () =>
    requests()
      .filter(({ op }) => op === "open")
      .map(({ spec }) => Object.keys(spec)[0]);
  await change({ option: { n: 1 } });
  await assert.rejects(change({ svg: "<svg/>", reload: true }), /pass nothing else/);
  await assert.rejects(change({ svg: "<svg/>", html: "x" }), /only one thing/);
  await assert.rejects(change({ image: "missing.png" }), /the Image: No such file\n.*did before/);
  await until(() => requests().at(-1).op === "ack" && opened().length === 3);
  assert.deepEqual([view.kind, view.status, view.failure], ["chart", "live", undefined]);
  // The chart's earlier change is made again.
  assert.equal(requests().filter(({ op }) => op === "update").length, 2);

  assert.match(textOf(await change({ svg: "<svg><title>Flow</title></svg>" })), /^Updated inline/);
  assert.deepEqual([view.kind, view.title, view.updates], ["svg", "Flow", []]);
  const { content } = await change({ html: "<script>throw 1</script>" });
  assert.match(textOf({ content }), /boom/);
  assert.deepEqual([view.kind, view.title], ["html", "Flow"]);
  assert.deepEqual(opened(), ["chart", "image", "chart", "svg", "html"]);
  views.freeze(view);
  await views.run(view);
  await until(() => opened().length === 6);
  assert.equal(opened().at(-1), "html");
});

test("another draft of HTML keeps the zoom, and nothing else takes it over", async () => {
  const { host, requests } = setup();
  const view = await showView(host, { html: "one", zoom: 2 });
  const change = (input: object) =>
    update(host, { view: view.id, ...input }, undefined, tuiContext);
  const zooms = () =>
    requests()
      .filter(({ op }) => op === "open")
      .map(({ spec }) => spec.zoom);
  await change({ html: "two" });
  // The user zooms.
  view.page.zoom = 1.5;
  await change({ html: "three" });
  await change({ svg: "<svg/>" });
  await change({ html: "four" });
  await until(() => zooms().length === 5);
  assert.deepEqual(zooms(), [2, 2, 1.5, undefined, undefined]);
});

test("a view shows its file again when that changes, but not if it's gone", async () => {
  const { views, host, requests } = setup();
  const { write, remove, ctx } = workspace();
  const opened = () => requests().filter(({ op }) => op === "open").length;
  write("plot.png", "1");
  const view = await showView(host, { image: "plot.png" }, ctx);
  await views.followFiles(later());
  write("plot.png", "two");
  // Somebody may still be writing it.
  await views.followFiles(Date.now());
  assert.equal(opened(), 1);
  await Promise.all([views.followFiles(later()), views.followFiles(later())]);
  await until(() => opened() === 2);
  remove("plot.png");
  await views.followFiles(later());
  assert.deepEqual([view.open, view.status], [true, "live"]);
  write("plot.png", "three");
  await views.followFiles(later());
  await until(() => opened() === 3);
  // The model sees a change it has just made, however recent.
  write("plot.png", "four, and looking");
  await update(host, { view: view.id, look: true }, undefined, ctx);
  await until(() => opened() === 4);
});

test("only the newest view of a file follows it, and only until it's stopped", async () => {
  const { views, host, requests } = setup();
  const { write, ctx } = workspace();
  write("plot.png", "1");
  const add = () => showView(host, { image: "plot.png" }, ctx);
  const [first, second] = [await add(), await add()];
  write("plot.png", "two");
  await views.followFiles(later());
  const opened = (id: string) =>
    requests().filter(({ op, view }) => op === "open" && view === id).length;
  await until(() => opened(second.id) === 2);
  assert.equal(opened(first.id), 1);
  await close(host, { view: second.id, keep: true });
  write("plot.png", "three");
  await views.followFiles(later());
  assert.equal(second.open, false);
});

test("an earlier view follows the file again once the newest is closed or shows something else", async () => {
  const { views, host, requests } = setup();
  const { write, ctx } = workspace();
  write("plot.png", "1");
  const add = () => showView(host, { image: "plot.png" }, ctx);
  const first = await add();
  const opened = () =>
    requests().filter(({ op, view }) => op === "open" && view === first.id).length;
  await close(host, { view: (await add()).id });
  write("plot.png", "two");
  await views.followFiles(later());
  await until(() => opened() === 2);
  await update(host, { view: (await add()).id, svg: "<svg/>" }, undefined, ctx);
  write("plot.png", "three");
  await views.followFiles(later());
  await until(() => opened() === 3);
});

test("a local page stopped by the limit on live views wakes when its file changes", async () => {
  const { views, host } = setup({ liveViews: 1 });
  const { write, ctx } = workspace();
  write("page.html", "1");
  const view = await showView(host, { url: "page.html" }, ctx);
  view.usedAt -= 1000;
  const chart = await showChart({ views, host });
  assert.deepEqual([view.open, chart.open], [false, true]);
  chart.usedAt -= 1000;
  write("page.html", "two");
  await views.followFiles(later());
  assert.deepEqual([view.open, chart.open], [true, false]);
});

test("a local page given as a file address reloads too", async () => {
  const { views, host, requests } = setup();
  const { write, path, ctx } = workspace();
  write("my page.html", "1");
  const url = `file://localhost${path("my page.html")}`;
  const view = await showView(host, { url }, ctx);
  // As the renderer reports it.
  view.page.url = pathToFileURL(path("my page.html")).href;
  write("my page.html", "two");
  await views.followFiles(later());
  await until(() => requests().some(({ op }) => op === "reload"));
});

test("a local page reloads when its file changes, unless the user has left it", async () => {
  const { views, host, requests } = setup();
  const { write, ctx } = workspace();
  write("page.html", "1");
  const view = await showView(host, { url: "page.html?a#b" }, ctx);
  const reloads = () => requests().filter(({ op }) => op === "reload").length;
  write("page.html", "two");
  await views.followFiles(later());
  await until(() => reloads() === 1);
  view.page.url = "https://example.com/";
  write("page.html", "three");
  await views.followFiles(later());
  view.page.url = undefined;
  // A reload the model asks for isn't done twice.
  write("page.html", "four!");
  await update(host, { view: view.id, reload: true }, undefined, ctx);
  await until(() => reloads() === 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await views.followFiles(later());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(reloads(), 2);
  // Nor is one by the user.
  write("page.html", "fifth");
  views.reloadForUser(view);
  await until(() => reloads() === 3);
  await views.followFiles(later());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(reloads(), 3);
});

test("a reload by the user doesn't make an older view follow the file", async () => {
  const { views, host, requests } = setup();
  const { write, ctx } = workspace();
  write("page.html", "1");
  const older = await showView(host, { url: "page.html" }, ctx);
  const newer = await showView(host, { url: "page.html" }, ctx);
  const reloaded = () =>
    requests()
      .filter(({ op }) => op === "reload")
      .map(({ view }) => view);
  views.reloadForUser(older);
  write("page.html", "two");
  await views.followFiles(later());
  await until(() => reloaded().length === 2);
  assert.deepEqual(reloaded(), [older.id, newer.id]);
});

test("a resting view wakes when its file changes", async () => {
  const { views, host } = setup();
  const { write, ctx } = workspace();
  write("plot.png", "1");
  const view = await showView(host, { image: "plot.png" }, ctx);
  views.sweep(Date.now() + 11 * 60_000);
  assert.deepEqual([view.open, view.status], [false, "still"]);
  write("plot.png", "two");
  await views.followFiles(later());
  assert.equal(view.open, true);
  await until(() => view.status === "live");
});

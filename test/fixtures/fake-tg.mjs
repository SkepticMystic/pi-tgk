#!/usr/bin/env node
// Stands in for `tg serve`: the same handshake and events, with a 1×1 PNG for every frame.
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { runInNewContext } from "node:vm";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";
const cache = process.argv[process.argv.indexOf("--cache") + 1];
const say = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
if (process.argv.includes("--help")) {
  console.log("Usage: tg serve [--cache=DIR]\nReads JSONL");
  process.exit();
}
if (process.env.FAKE_TG === "broken") {
  console.error("Error: no GPU today");
  process.exit(1);
}
say({
  event: "hello",
  protocol: process.env.FAKE_TG === "old" ? "1.1" : "1.3",
  version: "0.2.0",
  cell: { width: 10, height: 20 },
  ratio: 1,
  malloc: process.env.MALLOC_MMAP_THRESHOLD_,
});
say({ event: "ladybird", ok: true });
// Charts can ask for bad behavior: {"fake": "late-layout" | "wrong-frame" | "slow" | "animated" | "endless" | "fatal"}.
// Images called large.png or small.png have a size of their own.
const natural = new Map();
const refused = new Map();
const frames = new Map();
const sizes = new Map();
const animated = new Set();
const acting = new Set();
// Charts that never stop moving, and whether each may send a frame.
const endless = new Map();
setInterval(() => {
  for (const [view, credit] of endless) {
    if (credit) {
      endless.set(view, false);
      frame(view, sizes.get(view));
    }
  }
}, 10).unref();
// Charts come as JavaScript, which the real one runs the same way.
const optionOf = (source) => {
  const scope = { myChart: { on() {} } };
  runInNewContext(source, scope);
  return scope.option ?? {};
};
const frame = (view, { cols, rows }) => {
  const number = (frames.get(view) ?? 0) + 1;
  frames.set(view, number);
  say({ event: "frame", view, frame: number, png: PNG, width: 1, height: 1, cols, rows });
};
createInterface({ input: process.stdin })
  .on("line", (line) => {
    const request = JSON.parse(line);
    const { op, view } = request;
    if (process.env.FAKE_TG_LOG) appendFileSync(process.env.FAKE_TG_LOG, `${line}\n`);
    if (op === "open" || op === "resize") {
      if (request.spec?.url?.endsWith("crash")) process.exit(3);
      if (request.spec?.image?.endsWith("missing.png")) {
        say({ event: "error", view, fatal: true, cause: "load", message: "No such file" });
        return;
      }
      const size = { cols: request.cols, rows: request.rows };
      const chart = request.spec?.chart;
      const fake = chart === undefined ? undefined : optionOf(chart).fake;
      sizes.set(view, size);
      if (fake === "animated") animated.add(view);
      if (fake === "fatal") {
        say({ event: "error", view, fatal: true, cause: "content", message: "bad \x1b[2Joption" });
        return;
      }
      if (fake === "wrong-frame") {
        refused.set(view, size);
        say({ event: "layout", view, ...size, asked: size });
        frame(view, { cols: size.cols + 1, rows: size.rows });
        return;
      }
      const named = /(large|small)\.png$/.exec(request.spec?.image ?? "")?.[1];
      if (named !== undefined) natural.set(view, named === "large" ? 4000 : 50);
      const width = natural.get(view);
      const shown = Math.min(width, size.cols * 10);
      const own =
        width === undefined
          ? {}
          : {
              natural: { width, height: width },
              shown: { width: shown, height: shown },
              shrunk: shown < width,
            };
      say({ event: "layout", view, kind: "chart", ...size, asked: size, ...own });
      if (fake === "late-layout")
        say({ event: "layout", view, cols: 5, rows: 5, asked: { cols: 5, rows: 5 } });
      if (op === "open") say({ event: "loaded", view });
      if (op === "open" && typeof request.spec?.chart === "string")
        say({ event: "page", view, title: "tg chart" });
      frame(view, size);
      if (op === "open" && request.spec?.html?.includes("acts")) {
        acting.add(view);
        say({ event: "console", view, level: "info", text: 'tgk:action "too early"' });
      }
      if (request.spec?.html?.includes("says it loads")) {
        say({ event: "page", view, loading: true });
        say({ event: "page", view, loading: false });
      }
      if (request.spec?.html?.includes("throw"))
        say({ event: "console", view, level: "error", text: "boom \x1b[31m" });
      writeFileSync(`${cache}/${view}-${size.cols}x${size.rows}.png`, Buffer.from(PNG, "base64"));
      say({ event: "poster", view, file: "", generation: 1, ...size });
      if (op === "open" && fake === "endless") {
        endless.set(view, false);
        say({ event: "drawn", view });
      } else if (op === "open" && fake === "animated") {
        say({ event: "drawn", view });
        setTimeout(() => {
          say({ event: "console", view, level: "error", text: "late" });
          say({ event: "settled", view });
        }, 200);
      } else if (op === "open" && fake !== "slow" && !request.spec?.html?.includes("moving")) {
        say({ event: "settled", view });
      }
      if (request.spec?.html?.includes("reloads itself")) {
        // As the real one does, it doesn't settle a second time.
        say({ event: "page", view, loading: true });
        say({ event: "page", view, loading: false });
      }
      if (request.spec?.url?.endsWith("ticking")) {
        say({ event: "page", view, title: "Inbox" });
        setTimeout(() => say({ event: "page", view, title: "(1) Inbox" }), 100);
      }
    } else if (endless.has(view) && ["ack", "credit", "update"].includes(op)) {
      if (op === "credit" || request.credit) endless.set(view, true);
    } else if (op === "update" && request.update.fake === "crash") {
      process.exit(3);
    } else if (op === "update" && request.update.fake === "fatal") {
      say({ event: "error", view, fatal: true, cause: "content", message: "bad update" });
    } else if (op === "update" && request.update.fake === "animated") {
      frame(view, sizes.get(view));
    } else if (op === "update" || op === "navigate" || op === "reload") {
      if (op !== "update") {
        say({ event: "page", view, loading: true });
        say({ event: "page", view, loading: false });
      }
      say({ event: "settled", view });
    } else if (op === "credit" && refused.has(view)) {
      frame(view, refused.get(view));
      refused.delete(view);
      say({ event: "settled", view });
    } else if (op === "pointer" && request.kind === "press" && acting.has(view)) {
      for (const text of ["clicked", "tgk:action {oops", 'tgk:action {"picked":"b"}'])
        say({ event: "console", view, level: "info", text });
    } else if (op === "key" && request.key === "x") {
      say({ event: "console", view, level: "error", text: "late \x1b[31mtrouble" });
    } else if (op === "activity" && request.activity === "focused") {
      say({
        event: "dialog",
        view,
        kind: "prompt",
        message: "Name?\x1b[2J",
        default: "\x1b]52;c;eA==\x07me",
      });
    } else if (op === "snapshot") {
      const answer = { event: "snapshot", view, request: request.request, png: PNG };
      // The real one waits until the view has settled.
      setTimeout(() => say({ ...answer, width: 1, height: 1 }), animated.has(view) ? 300 : 0);
    }
  })
  .on("close", () =>
    setTimeout(() => process.exit(0), process.env.FAKE_TG === "slow-exit" ? 300 : 0),
  );

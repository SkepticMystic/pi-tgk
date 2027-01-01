// What the model's tools and /tgk put in the transcript.

import assert from "node:assert/strict";
import { appendFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TGK_VERSION } from "../src/install.ts";
import { bars, BLUE, GREEN, PINK, RED, test, until } from "./driver.ts";
import { Shot } from "./shot.ts";
import { browsers, call, enlarged, lighten, picture, saved, solid } from "./steps.ts";

test("pages fill the width, and SVGs and images keep their own size", async ({ launch }) => {
  const pi = await launch({ terminal: "kitty" });
  await picture(pi, "dot.png", "120x60", BLUE);
  await picture(pi, "photo.jpg", "150x40", PINK);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60"><title>Badge</title><rect width="200" height="60" fill="${RED}"/></svg>`;
  await call(
    pi,
    ["tgk_show", { html: solid(GREEN), title: "Front page", height: 6 }],
    ["tgk_show", { svg }],
    ["tgk_show", { image: "dot.png" }],
    ["tgk_show", { image: "photo.jpg" }],
  );
  const html = await pi.sees(GREEN);
  assert.ok(html.width > 1100, `a page ${html.width} wide`);
  const near = (color: string, width: number, height: number) =>
    pi.until(`${color} at ${width}×${height}`, (shot) => {
      const box = shot.box(color);
      return box && Math.abs(box.width - width) <= 2 && Math.abs(box.height - height) <= 2;
    });
  await near(RED, 200, 60);
  await near(BLUE, 120, 60);
  await near(PINK, 150, 40);
  const text = await pi.text();
  for (const title of [
    "HTML · Front page",
    "SVG · Badge",
    "Image · dot.png",
    "Image · photo.jpg",
  ]) {
    assert.ok(text.includes(title), title);
  }
});

test("an HTML document's body fills the view with its color, and without one the terminal's shows", async ({
  launch,
}) => {
  const pi = await launch({ terminal: "kitty", background: "#102040" });
  const fills = (color: string) =>
    pi.until(`${color} to fill it`, (shot) => (shot.box(color)?.height ?? 0) > 100);
  const show = (html: string) => call(pi, ["tgk_show", { html, height: 8 }]);
  await show(`<!doctype html><style>body { background: ${GREEN} }</style>Hello`);
  await fills(GREEN);

  // As Tailwind does it: the styles come from a script, after the page has loaded.
  await show(
    `<html><head><script>onload = () => setTimeout(() => {
      const style = document.createElement("style");
      style.textContent = ".blue { background: ${BLUE} }";
      document.head.append(style);
    }, 300)</script></head><body class="blue">Hello</body></html>`,
  );
  await fills(BLUE);

  await show(`<style>html { background: ${PINK} } body { background: ${GREEN} }</style>Hello`);
  await fills(PINK);

  // Half of this over the terminal's #102040.
  await show(`<style>body { background: rgb(240 224 192 / 50%) }</style>Hello`);
  await fills("#808080");

  await show(`<div style="width: 60px; height: 60px; background: ${RED}"></div>`);
  const { left, top, width } = await pi.sees(RED);
  const beside = { x: left + width + 100, y: top + 30 };
  assert.equal((await pi.shot()).pixel(beside.x, beside.y), "#102040");
  await lighten(pi, "#fff0c0");
  await pi.until("a light page", (shot) => shot.pixel(beside.x, beside.y) === "#fff0c0");
  await pi.sees(RED);
});

test("updates change a chart where it is, and closing it takes the picture away", async ({
  launch,
}) => {
  const pi = await launch({ terminal: "kitty", mode: "regular" });
  const chart = {
    animation: false,
    xAxis: { type: "value", min: 0, max: 4 },
    yAxis: { max: 100 },
    series: [{ type: "bar", barWidth: 60, data: [[1, 100]], itemStyle: { color: RED } }],
  };
  const { views } = await call(pi, ["tgk_show", { chart, title: "Sales" }]);
  const [view] = views;
  const before = await pi.sees(RED);

  const option = { series: [{ itemStyle: { color: BLUE } }] };
  const updated = await call(pi, ["tgk_update", { view, option, look: true }]);
  assert.match(updated.text, /Updated inline/);
  const looked = await Shot.from(updated.images[0]!);
  assert.ok(looked.box(BLUE) && !looked.box(RED), "the model sees the new color");
  assert.equal((await readdir(join(pi.agent, "tgk/posters/looks"))).length, 1);
  const after = await pi.sees(BLUE);
  assert.deepEqual([after.left, after.top, after.width], [before.left, before.top, before.width]);

  await call(pi, ["tgk_update", { view, append: { seriesIndex: 0, data: [[3, 100]] } }]);
  const both = await pi.sees(BLUE);
  assert.ok(both.width > 2 * after.width, "a second bar stands apart from the first");

  await until("a picture on disk", async () => (await saved(pi, view!)).length > 0);
  await call(pi, ["tgk_close", { view }]);
  await pi.gone(BLUE);
  await pi.reads(/Chart · Sales +closed/);
  await until("no picture on disk", async () => (await saved(pi, view!)).length === 0);
});

test("a view that was only stopped keeps its picture, and runs again when opened", async ({
  launch,
}) => {
  const pi = await launch();
  const { views } = await call(pi, ["tgk_show", { chart: bars(RED, [100]) }]);
  const inline = await pi.sees(RED);
  const running = await browsers(pi);
  await call(pi, ["tgk_close", { view: views[0], keep: true }]);
  await until("its browser to go", async () => (await browsers(pi)) < running);
  assert.equal((await pi.sees(RED)).height, inline.height);
  await pi.click(inline);
  await enlarged(pi, RED, inline);
  await until("its browser to be back", async () => (await browsers(pi)) >= running);
});

test("a chart follows its feed without the model", async ({ launch }) => {
  const pi = await launch({ mode: "regular" });
  const feed = join(pi.work, "data.ndjson");
  const line = (color: string) => `${JSON.stringify({ series: [{ itemStyle: { color } }] })}\n`;
  await writeFile(feed, line(GREEN));
  await call(pi, ["tgk_show", { chart: bars(RED, [100]), feed: "data.ndjson" }]);
  await pi.sees(GREEN);
  const requests = pi.model.requests.length;
  await appendFile(feed, line(BLUE));
  await pi.sees(BLUE);
  assert.equal(pi.model.requests.length, requests);
});

test("what goes wrong in a view reaches the model and its card", async ({ launch, site }) => {
  const pi = await launch({ terminal: "kitty" });
  const { url } = await site({ "/slow": () => {} });
  const { text } = await call(
    pi,
    ["tgk_show", { chart: "throw new Error('boom')" }],
    ["tgk_show", { html: solid(GREEN, "<script>nowhere()</script>"), height: 3 }],
    ["tgk_show", { url: "http://127.0.0.1:1", height: 3 }],
    ["tgk_show", { image: "missing.png" }],
    ["tgk_show", { url: `${url}/slow`, height: 3 }],
  );
  assert.match(text, /Couldn't show the Chart: .*boom/);
  assert.match(text, /Errors reported while rendering:\n- .*nowhere/);
  assert.match(text, /Page title: .*reach/);
  assert.match(text, /couldn't read .*missing\.png/i);
  assert.match(text, /Page is still loading/);
  await pi.reads(/✗ .*boom/);
  await pi.reads(/✗ .*missing\.png/);
  await pi.reads(/HTML +1 error · click to expand/);
});

test("/tgk shows files, as tall as asked, and an image tells its size full screen", async ({
  launch,
}) => {
  const pi = await launch({ terminal: "kitty" });
  await writeFile(join(pi.work, "chart.json"), JSON.stringify(bars(RED, [100])));
  await writeFile(join(pi.work, "page.html"), solid(GREEN));
  await picture(pi, "shot.png", "3000x1500", BLUE);
  await pi.enter("/tgk chart.json --height 8");
  await pi.sees(RED);
  await pi.enter("/tgk page.html --height 5");
  await pi.sees(GREEN);
  await pi.enter("/tgk shot.png --height 10");
  const inline = await pi.sees(BLUE);
  // 10 rows of 18 pixels.
  assert.ok(Math.abs(inline.height - 180) <= 2, `${inline.height} pixels`);
  await pi.click(inline);
  await pi.reads(/3000×1500 · shown at \d+%/);
  assert.equal(pi.model.requests.length, 0);
});

test("/tgk tells its status, and stops the renderer until a view is opened", async ({ launch }) => {
  const pi = await launch({ terminal: "kitty", mode: "regular" });
  await call(pi, ["tgk_show", { chart: bars(RED, [100]), height: 8 }]);
  const inline = await pi.sees(RED);
  await pi.enter("/tgk status");
  const status = await pi.reads("Usage: /tgk");
  assert.ok(status.includes(`Renderer: tgk ${TGK_VERSION} from its own download`), status);
  assert.match(status, /Terminal: kitty, live views over shared memory/);
  assert.match(status, /Views: 1, 1 live/);
  await pi.enter("/tgk stop");
  await until("the renderer to stop", async () => (await pi.renderers()).length === 0);
  await pi.sees(RED);
  await pi.key("ctrl+alt+g");
  await enlarged(pi, RED, inline);
  assert.equal((await pi.renderers()).length, 1);
});

test("/tgk open and /tgk close ask which view", async ({ launch }) => {
  const pi = await launch({ terminal: "kitty" });
  await call(pi, ["tgk_show", { chart: bars(RED, [100]), title: "First", height: 8 }]);
  await call(pi, ["tgk_show", { html: solid(GREEN), title: "Second", height: 8 }]);
  await pi.sees(RED);
  await pi.sees(GREEN);
  await pi.enter("/tgk open");
  // The latest one comes first.
  await pi.reads(/HTML · Second \(v\w+\)[^]*Chart · First \(v\w+\)/);
  await pi.key("Down", "Return");
  await pi.gone(GREEN);
  const full = await pi.sees(RED);
  assert.ok(full.height > 400, `a chart ${full.height} tall`);
  await pi.key("Escape");
  await pi.sees(GREEN);
  await pi.enter("/tgk close");
  await pi.reads(/Chart · First \(v\w+\)[^]*HTML · Second \(v\w+\)/);
  await pi.key("Return");
  await pi.gone(RED);
  await pi.reads(/Chart · First +closed/);
  await pi.sees(GREEN);
});

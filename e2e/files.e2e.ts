// Views of files that change, views that change in place, and what the model hears about views afterwards.

import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bars, BLUE, CYAN, GREEN, PINK, RED, test, until, YELLOW } from "./driver.ts";
import { Shot } from "./shot.ts";
import { call, picture, solid } from "./steps.ts";

const svg = (color: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60"><rect width="200" height="60" fill="${color}"/></svg>`;

test("images, SVGs and pages follow their files, each in its newest view", async ({ launch }) => {
  const pi = await launch({ mode: "regular" });
  await picture(pi, "dot.png", "120x60", RED);
  await writeFile(join(pi.work, "badge.svg"), svg(YELLOW));
  await writeFile(join(pi.work, "page.html"), solid(CYAN));
  await call(pi, ["tgk_show", { image: "dot.png" }]);
  await call(
    pi,
    ["tgk_show", { image: "dot.png" }],
    ["tgk_show", { image: "badge.svg" }],
    ["tgk_show", { url: "page.html", height: 4 }],
  );
  const both = await pi.sees(RED);
  await pi.sees(YELLOW);
  await pi.sees(CYAN);
  const requests = pi.model.requests.length;
  await picture(pi, "dot.png", "120x60", GREEN);
  await writeFile(join(pi.work, "badge.svg"), svg(BLUE));
  await writeFile(join(pi.work, "page.html"), solid(PINK));
  const newest = await pi.sees(GREEN);
  await pi.sees(BLUE);
  await pi.sees(PINK);
  const older = await pi.sees(RED);
  assert.equal(older.top, both.top);
  assert.ok(older.top + older.height < newest.top, "only the lower picture is new");
  assert.equal(pi.model.requests.length, requests);
});

test("another document takes a view's place, and the old one returns if that fails", async ({
  launch,
}) => {
  const pi = await launch({ terminal: "kitty", mode: "regular" });
  const { views } = await call(pi, ["tgk_show", { html: solid(RED), title: "Draft", height: 8 }]);
  const view = views[0]!;
  const first = await pi.sees(RED);
  const updated = await call(pi, ["tgk_update", { view, html: solid(GREEN) }]);
  assert.match(updated.text, /^Updated inline/);
  assert.deepEqual(await pi.sees(GREEN), first);
  assert.equal((await pi.shot()).box(RED), undefined);
  const failed = await call(pi, ["tgk_update", { view, image: "missing.png" }]);
  assert.match(failed.text, /Couldn't show the Image: [^]*The view shows what it did before/);
  assert.deepEqual(await pi.sees(GREEN), first);
  await call(pi, ["tgk_update", { view, svg: svg(BLUE) }]);
  await pi.sees(BLUE);
  await pi.gone(GREEN);
  await pi.reads("SVG · Draft");
});

test("the model can look at a view as it is now", async ({ launch }) => {
  const pi = await launch();
  const feed = join(pi.work, "data.ndjson");
  await writeFile(feed, "");
  const { views, images } = await call(pi, [
    "tgk_show",
    { chart: bars(RED, [100]), feed: "data.ndjson" },
  ]);
  assert.equal(images.length, 0);
  const before = await pi.sees(RED);
  await appendFile(feed, `${JSON.stringify({ series: [{ itemStyle: { color: BLUE } }] })}\n`);
  await pi.sees(BLUE);
  const look = await call(pi, ["tgk_update", { view: views[0], look: true }]);
  const seen = await Shot.from(look.images[0]!);
  assert.ok(seen.box(BLUE) && !seen.box(RED), "the model sees the color from the feed");
  assert.equal((await pi.sees(BLUE)).height, before.height);
});

test("the model hears of a later error with its next turn, and only once", async ({
  launch,
  site,
}) => {
  const pi = await launch({ terminal: "kitty" });
  let broken = false;
  const { url } = await site({
    "/": solid(
      GREEN,
      `<script>
const timer = setInterval(async () => {
  if (await (await fetch("/broken")).text() !== "true") return;
  clearInterval(timer);
  throw new Error("too late");
}, 200);
</script>`,
    ),
    "/broken": (_url, response) => void response.end(String(broken)),
  });
  const { text } = await call(pi, ["tgk_show", { url, height: 8 }]);
  assert.doesNotMatch(text, /Errors reported/);
  const { requests } = pi.model;
  const before = requests.length;
  broken = true;
  await pi.reads(/1 error · click to expand/);
  assert.equal(requests.length, before, "an error starts no turn");
  for (const prompt of ["and now", "and then"]) {
    const count = requests.length;
    await pi.ask(prompt, { text: "Well." });
    await until("the model to be asked", () => requests.length > count);
    const told = JSON.stringify(requests.at(-1)!.messages).split("New errors in views").length - 1;
    assert.equal(told, 1, `after "${prompt}"`);
    assert.match(JSON.stringify(requests.at(-1)!.messages), /too late/);
  }
});

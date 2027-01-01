// What happens to views over time: when they're out of sight, out of use, or from an earlier session.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { bars, BLUE, GREEN, PINK, RED, type Session, test, until } from "./driver.ts";
import { Shot } from "./shot.ts";
import { browsers, call, enlarged, saved, solid } from "./steps.ts";

const exec = promisify(execFile);
/** Enough to push everything before it off the screen. */
const LONG = Array.from({ length: 40 }, (_, index) => `Line ${index}.`).join("\n\n");
const MIDDLE = { x: 640, y: 300 };

/** Waits until the saved picture of a view has this color. The renderer writes it once the view has been still. */
async function onDisk(pi: Session, view: string, color: string): Promise<void> {
  await until(`a ${color} picture of ${view} on disk`, async () => {
    for (const name of await saved(pi, view)) {
      const picture = await readFile(join(pi.agent, "tgk/posters", name));
      // It may be half written.
      const shot = await Shot.from(picture).catch(() => undefined);
      if (shot?.box(color) !== undefined) return true;
    }
    return false;
  });
}

test("a resumed session shows its last pictures, and runs a view only when it's opened", async ({
  launch,
}) => {
  const earlier = await launch({ terminal: "kitty" });
  const shown = await call(
    earlier,
    ["tgk_show", { chart: bars(RED, [100]), title: "Kept", height: 6 }],
    ["tgk_show", { html: solid(GREEN), title: "Gone", height: 6 }],
  );
  const [kept, closed] = shown.views;
  await call(
    earlier,
    ["tgk_update", { view: kept, option: { series: [{ itemStyle: { color: BLUE } }] } }],
    ["tgk_close", { view: closed }],
  );
  const block = JSON.stringify({ chart: bars(PINK, [100]), height: 6 });
  const text = `In a reply:\n\n\`\`\`tgk\n${block}\n\`\`\`\n\nBye.`;
  await earlier.ask("explain", { text });
  await earlier.sees(BLUE);
  await earlier.sees(PINK);
  await onDisk(earlier, kept!, BLUE);
  // Views in replies have ids of their own, which start with an r.
  await onDisk(earlier, "r", PINK);
  assert.equal(await earlier.quit(), 0);

  const pi = await launch({ terminal: "kitty", after: earlier, args: ["--continue"] });
  const inline = await pi.sees(BLUE);
  await pi.sees(PINK);
  await pi.reads(/Chart · Kept +click to load/);
  await pi.reads(/HTML · Gone +closed/);
  assert.equal((await pi.shot()).box(GREEN), undefined);
  assert.deepEqual(await pi.renderers(), []);

  // It starts from what the model first asked for: updates aren't saved with the session.
  await pi.click(inline);
  await enlarged(pi, RED, inline);
  assert.equal((await pi.renderers()).length, 1);
});

test("in regular mode, the shortcut loads a chart from an earlier session", async ({ launch }) => {
  const earlier = await launch({ mode: "regular" });
  const { views } = await call(earlier, ["tgk_show", { chart: bars(RED, [100]) }]);
  await earlier.sees(RED);
  await onDisk(earlier, views[0]!, RED);
  assert.equal(await earlier.quit(), 0);

  const pi = await launch({ mode: "regular", after: earlier, args: ["--continue"] });
  const inline = await pi.sees(RED);
  assert.deepEqual(await pi.renderers(), []);
  await pi.key("ctrl+alt+g");
  await enlarged(pi, RED, inline);
});

test("past the limit on live views, the oldest stops and keeps its picture", async ({ launch }) => {
  const pi = await launch({ terminal: "kitty", config: { liveViews: 1 } });
  const blinking = (one: string, other: string) =>
    solid(
      one,
      `<script>let on = false;
setInterval(() => document.documentElement.style.background = (on = !on) ? "${other}" : "${one}", 200);</script>`,
    );
  await call(pi, ["tgk_show", { html: blinking(RED, GREEN), height: 8 }]);
  const blinks = async (one: string, other: string) => {
    await pi.until(one, (shot) => shot.box(one));
    await pi.until(other, (shot) => shot.box(other));
  };
  await blinks(RED, GREEN);
  await call(pi, ["tgk_show", { html: blinking(BLUE, PINK), height: 8 }]);
  await blinks(BLUE, PINK);
  // Long enough for several changes of color, had it gone on.
  const seen = new Set<string>();
  for (let count = 0; count < 8; count += 1) {
    const shot = await pi.shot();
    for (const color of [RED, GREEN]) if (shot.box(color)) seen.add(color);
    await sleep(130);
  }
  assert.equal(seen.size, 1, `the first view shows ${[...seen].join(" and ")}`);
  await pi.enter("/tgk status");
  await pi.reads("Views: 2, 1 live");
});

test("a chart nobody looks at stops after a while, and a web page doesn't", async ({
  launch,
  site,
}) => {
  const pi = await launch({ terminal: "kitty", config: { idleMinutes: 0.05 } });
  const { url } = await site({ "/": solid(GREEN) });
  await call(
    pi,
    ["tgk_show", { chart: bars(RED, [100]), height: 8 }],
    ["tgk_show", { url, height: 8 }],
  );
  await pi.sees(RED);
  await pi.sees(GREEN);
  const running = await browsers(pi);
  await pi.ask("explain", { text: LONG });
  await pi.gone(RED);
  // It looks for idle views every 30 seconds.
  await until("one browser to go", async () => (await browsers(pi)) < running, 45_000);
  await pi.enter("/tgk status");
  await pi.reads("Views: 2, 1 live");
  await pi.wheel(MIDDLE, -80);
  await pi.sees(RED);
});

test("a page that is scrolled away runs slowly, and is up to date when it's back", async ({
  launch,
  site,
}) => {
  const pi = await launch();
  let color = RED;
  const { url, visits } = await site({
    "/": solid(
      RED,
      `<script>
const step = async () => {
  document.documentElement.style.background = await (await fetch("/frame")).text();
  requestAnimationFrame(step);
};
step();
</script>`,
    ),
    "/frame": (_url, response) => void response.end(color),
  });
  /** How many frames the page draws in a second. */
  const rate = async () => {
    const before = visits.length;
    await sleep(1000);
    return visits.length - before;
  };
  await call(pi, ["tgk_show", { url, height: 8 }]);
  await pi.sees(RED);
  await until("the page to run at full speed", async () => (await rate()) >= 12);
  await pi.ask("explain", { text: LONG });
  await pi.gone(RED);
  await until("the page to slow down", async () => {
    const frames = await rate();
    return frames > 0 && frames <= 6;
  });
  color = BLUE;
  await pi.wheel(MIDDLE, -80);
  await pi.sees(BLUE);
  await until("the page to speed up", async () => (await rate()) >= 12);
});

test("charts hold still and have the background that the settings ask for", async ({ launch }) => {
  const background = "#005030";
  const pi = await launch({ config: { motion: false, background } });
  const slow = { animation: true, animationDuration: 60_000, animationEasing: "linear" };
  await call(
    pi,
    ["tgk_show", { chart: bars(RED, [100]), height: 10 }],
    ["tgk_show", { chart: bars(BLUE, [100], slow), height: 10 }],
  );
  const still = await pi.sees(RED);
  const moving = await pi.sees(BLUE);
  assert.equal(moving.height, still.height);
  const behind = await pi.sees(background);
  assert.ok(behind.width > 1000, `a background ${behind.width} wide`);
});

test("charts are light in a light terminal", async ({ launch }) => {
  const pi = await launch({ background: "#fff0c0" });
  const { images } = await call(pi, ["tgk_show", { chart: bars(RED, [100]), look: true }]);
  const picture = await Shot.from(images[0]!);
  assert.equal(picture.pixel(1, 1), "#fff0c0");
});

test("charts follow the terminal from dark to light", async ({ launch }) => {
  const pi = await launch({ terminal: "kitty", background: "#102040" });
  await call(pi, ["tgk_show", { chart: bars(RED, [100]) }]);
  const bar = await pi.sees(RED);
  // Next to the bar, where the chart shows its background.
  const beside = { x: bar.left - 20, y: bar.top + 20 };
  assert.equal((await pi.shot()).pixel(beside.x, beside.y), "#102040");
  // prettier-ignore
  await exec("kitten", ["@", "--to", `unix:${join(pi.home, "kitty")}`, "set-colors", "background=#fff0c0", "foreground=#202020"]);
  await pi.until("a light chart", (shot) => shot.pixel(beside.x, beside.y) === "#fff0c0");
  await pi.sees(RED);
});

test("pictures are still there after switching between pi's modes", async ({ launch }) => {
  const pi = await launch({ terminal: "kitty" });
  await call(pi, ["tgk_show", { chart: bars(RED, [100]), height: 8 }]);
  await pi.reads("click to expand");
  for (const hint of ["ctrl+alt+g to expand", "click to expand"]) {
    await pi.enter("/settings");
    await pi.reads("Type to search");
    await pi.type("tui mode");
    await pi.reads(/→ TUI mode/);
    await pi.key("Return", "Escape");
    await pi.reads(hint);
    await pi.sees(RED);
  }
});

import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { bars, type Options, RED, type Session, test, until, YELLOW } from "./driver.ts";
import { button, FullPage, openPage, page, PAPER, serve } from "./page.ts";

// In fullscreen mode, pi takes care of the mouse. In regular mode, tgk has to do it.
const terminals: Options[] = [
  { terminal: "ghostty", mode: "regular" },
  { terminal: "kitty", mode: "regular" },
];

/** Starts pi with another extension, whose tool `choose` asks the user something. */
async function launchWithChooser(
  launch: (options: Options) => Promise<Session>,
  setup: Options,
): Promise<Session> {
  const path = join(await mkdtemp(join(tmpdir(), "e2e-extension-")), "chooser.ts");
  await writeFile(
    path,
    `export default (pi) => pi.registerTool({
  name: "choose",
  label: "Choose",
  description: "Asks the user",
  parameters: { type: "object", properties: {} },
  execute: async (id, args, signal, onUpdate, ctx) => {
    const text = "Chose " + (await ctx.ui.select("Which one?", ["first", "second", "third"]));
    return { content: [{ type: "text", text }], details: {} };
  },
});`,
  );
  return launch({ ...setup, args: ["-e", path] });
}

/** Opens a page full screen. The model calls `choose` once the file `go` exists. */
async function openBeforeQuestion(pi: Session, url: string): Promise<FullPage> {
  await pi.ask(
    "show it",
    { tools: [["tgk_show", { url }]] },
    { tools: [["bash", { command: `until [ -e ${pi.home}/go ]; do sleep 0.1; done` }]] },
    { tools: [["choose", {}]] },
    { text: "Well." },
  );
  await pi.sees(PAPER);
  await pi.key("ctrl+alt+g");
  return FullPage.opened(pi);
}

test.for(terminals)(
  "the mouse works in a full-screen page except while an extension asks something, in $terminal",
  async (setup, { launch, site }) => {
    const pi = await launchWithChooser(launch, setup);
    const web = await serve(site, {
      "/": page(`${button(RED, "say('click')")}
        <div style="top: 300px; background: ${YELLOW}" onmouseenter="say('enter')" onmouseleave="say('leave')"
          onpointerdown="from = event.x" onpointerup="say(event.x > from + 100 ? 'drag' : 'press')"></div>
        <script>
          // One notch can arrive in several parts.
          let timer;
          onwheel = () => { clearTimeout(timer); timer = setTimeout(() => say("wheel"), 200); };
        </script>`),
    });
    const full = await openBeforeQuestion(pi, web.url);
    const [red, yellow] = [await pi.sees(RED), await pi.sees(YELLOW)];
    const beside = { x: yellow.x, y: yellow.y + 150 };
    const uses = [
      [() => pi.move(yellow), "enter"],
      [() => pi.drag({ x: yellow.left + 20, y: yellow.y }, yellow), "drag"],
      [() => pi.move(beside), "leave"],
      [() => pi.wheel(beside, 1), "wheel"],
      [() => pi.click(red), "click"],
    ] as const;
    const reload = full.cell(20, 0);
    for (const [use, effect] of uses) {
      await use();
      await web.hears(effect);
    }
    await pi.click(reload);
    await until("the page to reload", () => web.visits().length === 2);
    await pi.sees(RED);

    await writeFile(join(pi.home, "go"), "");
    await until("the call that needs an answer", () => pi.model.requests.length === 3);
    // The question is hidden below the page, which is a known bug (see below), so there's nothing to wait for.
    await sleep(1000);
    for (const [use] of uses) await use();
    await pi.click(reload);
    // Long enough for the page to have noticed.
    await sleep(1000);
    await web.hears();
    assert.equal(web.visits().length, 2);
    await pi.key("Down", "Down", "Return");
    await until("the answer", () => pi.model.requests.length === 4);
    assert.equal(pi.model.result()?.text, "Chose third");

    for (const [use, effect] of uses) {
      await use();
      await web.hears(effect);
    }
    await pi.key("Escape");
    await pi.until(
      "the page back in place",
      (shot) => (shot.box(PAPER)?.width ?? 0) < full.picture.width,
    );
    await pi.ask("hello", { text: "Yes." });
    await until("the prompt", () => pi.model.requests.length === 5);
    assert.match(
      JSON.stringify(pi.model.requests.at(-1)?.messages.at(-1)?.content),
      /^("|\[.*")hello"/,
    );
  },
);

test("clicks are exact to the pixel, also after Ghostty's own zoom keys", async ({
  launch,
  site,
}) => {
  const pi = await launch({ terminal: "ghostty", mode: "regular" });
  const web = await serve(site, {
    "/": page(`<script>onpointerdown = (event) => say(Math.round(event.clientX))</script>`),
  });
  let full = await openPage(pi, web.url);
  const clicksLand = async () => {
    const { left, y } = full.picture;
    for (const at of [200, 203, 206, 209]) {
      await pi.click({ x: left + at, y });
      const x = Number(await web.next());
      assert.ok(Math.abs(x - at) <= 1, `a click at ${at} arrived at ${x}`);
    }
  };
  await clicksLand();
  const { cols } = full;
  await pi.key("ctrl+minus", "ctrl+minus");
  full = await until("the page with smaller cells", async () => {
    const now = await FullPage.opened(pi);
    return now.cols > cols && now;
  });
  await clicksLand();
});

// A full-screen view covers the dialogs of other extensions, which have the keys all the same.
test("known bug: a question from an extension is hidden below a full-screen page", async ({
  launch,
  site,
}) => {
  const pi = await launchWithChooser(launch, { terminal: "kitty" });
  const web = await serve(site, { "/": page("") });
  await openBeforeQuestion(pi, web.url);
  await writeFile(join(pi.home, "go"), "");
  await until("the call that needs an answer", () => pi.model.requests.length === 3);
  await assert.rejects(pi.reads("Which one?", 5000), /Waited 5s for Which one\?/);
  // It was there all the time.
  await pi.key("Down", "Return");
  await until("the answer", () => pi.model.requests.length === 4);
  assert.equal(pi.model.result()?.text, "Chose second");
});

test.for(terminals)(
  "the terminal has its mouse back after a full-screen page, in $terminal",
  async (setup, { launch, site }) => {
    const pi = await launch(setup);
    const web = await serve(site, { "/": page("") });
    const full = await openPage(pi, web.url);
    await pi.key("Escape");
    await pi.until(
      "the page back in place",
      (shot) => (shot.box(PAPER)?.width ?? 0) < full.picture.width,
    );
    // The chart tells when the text above it has arrived.
    await pi.ask(
      "talk",
      {
        text: Array.from({ length: 40 }, () => "selected words").join("\n\n"),
        tools: [["tgk_show", { chart: bars(YELLOW, [100]), height: 4 }]],
      },
      { text: "Yes." },
    );
    const chart = await pi.sees(YELLOW);
    assert.equal((await pi.shot()).box(PAPER), undefined);

    // A middle click pastes what was selected.
    await pi.drag(
      { x: full.cell(1, 0).x, y: chart.top - 200 },
      { x: full.cell(60, 0).x, y: chart.top - 160 },
    );
    await pi.click(chart, 2);
    await until("the selection as a prompt", async () => {
      // Pasting takes the terminal a moment, and Return does nothing before that.
      await pi.key("Return");
      return pi.model.requests.length === 5;
    });
    assert.match(JSON.stringify(pi.model.requests.at(-1)!.messages.at(-1)), /selected words/);
    await pi.wheel(chart, -60);
    await pi.sees(PAPER);
  },
);

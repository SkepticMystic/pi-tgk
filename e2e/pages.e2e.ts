import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bars, CYAN, GREEN, type Options, RED, test, until, YELLOW } from "./driver.ts";
import type { Turn } from "./model.ts";
import { button, FullPage, openPage, page, PAPER, serve } from "./page.ts";
import { enlarged, shownView } from "./steps.ts";

const ghostty: Options = { terminal: "ghostty", mode: "fullscreen" };
const ghosttyRegular: Options = { terminal: "ghostty", mode: "regular" };
const kitty: Options = { terminal: "kitty", mode: "fullscreen" };
const kittyRegular: Options = { terminal: "kitty", mode: "regular" };

test.for([ghostty, kitty])(
  "a click on a page opens it, and Esc brings it back as it was left, in $terminal",
  async (setup, { launch, site }) => {
    const pi = await launch(setup);
    const web = await serve(site, {
      "/": page(`${button(RED, `this.style.background = '${GREEN}'`)}
        <div style="top: 1000px; left: 0; width: 100%; height: 3000px; background: ${YELLOW}"></div>`),
    });
    await pi.ask("show it", { tools: [["tgk_show", { url: web.url }]] }, { text: "There." });
    await pi.answered();
    const inline = await pi.sees(PAPER);
    await pi.click(inline);
    await FullPage.opened(pi);
    await pi.click(await pi.sees(RED));
    await pi.sees(GREEN);
    await until("the page's lower part", async () => {
      await pi.wheel(inline, 10);
      return (await pi.shot()).box(PAPER) === undefined;
    });
    await FullPage.opened(pi, YELLOW);
    await pi.key("Escape");
    await pi.until("the page back in place", (shot) => shot.box(YELLOW)?.width === inline.width);
    await pi.click(inline);
    await FullPage.opened(pi, YELLOW);
    await until("the button, still green", async () => {
      await pi.wheel(inline, -10);
      return (await pi.shot()).box(GREEN);
    });
    assert.deepEqual(web.visits(), ["/"]);
  },
);

test.for([ghosttyRegular, kittyRegular])(
  "the shortcut and /tgk open show a page in regular mode, in $terminal",
  async (setup, { launch, site }) => {
    const pi = await launch(setup);
    const web = await serve(site, { "/": page(button(RED, "say('clicked')")) });
    await pi.ask("show it", { tools: [["tgk_show", { url: web.url }]] }, { text: "There." });
    const inline = await pi.sees(PAPER);
    for (const open of [() => pi.key("ctrl+alt+g"), () => pi.enter("/tgk open")]) {
      await open();
      await FullPage.opened(pi);
      await pi.click(await pi.sees(RED));
      await web.hears("clicked");
      await pi.key("Escape");
      await pi.until("the page back in place", (shot) => shot.box(PAPER)?.width === inline.width);
    }
  },
);

test.for([ghosttyRegular, kitty])(
  "a page gets what is typed, pasted and pressed, in $terminal",
  async (setup, { launch, site }) => {
    const pi = await launch(setup);
    const web = await serve(site, {
      "/": page(`<form onsubmit="event.preventDefault(); say('sent ' + name.value)">
          <input name="name" style="top: 100px; background: ${RED}">
          <textarea style="top: 200px; background: ${YELLOW}" oninput="say(this.value)"></textarea>
        </form>`),
    });
    await openPage(pi, web.url);
    // Before typing: under load, Ghostty's paste key right after an emoji key can type the emoji again.
    await pi.copy("één\n  漢字\n😀 <b>");
    await pi.click(await pi.sees(YELLOW));
    await pi.key("ctrl+shift+v");
    await web.hears("één\n  漢字\n😀 <b>");
    await pi.key("Return");
    await web.hears("één\n  漢字\n😀 <b>\n");
    await pi.key("shift+Tab");
    await pi.type("aé漢😀 b");
    await pi.key("Return");
    await web.hears("sent aé漢😀 b");
    await pi.key("BackSpace", "Left", "BackSpace", "x", "Return");
    await web.hears("sent aé漢x ");
  },
);

test("links are followed, and keys and buttons go through the history and reload", async ({
  launch,
  site,
}) => {
  const pi = await launch(kitty);
  const link = (attributes: string) =>
    `<a ${attributes} style="background: ${RED}; top: 100px"></a>`;
  const web = await serve(site, {
    "/": page(link("href=/two")),
    "/two": page(link("href=/three target=_blank"), GREEN),
    "/three": page("", YELLOW),
  });
  const full = await openPage(pi, web.url);
  await pi.move(await pi.sees(RED));
  await pi.reads(new RegExp(`\\n${web.url}/two\\s*$`));
  await pi.click(await pi.sees(RED));
  await pi.sees(GREEN);
  await pi.key("alt+Left");
  await pi.sees(PAPER);
  await pi.key("alt+Right");
  await pi.sees(GREEN);
  await full.toolbar("‹ back");
  await pi.sees(PAPER);
  await full.toolbar("forward ›");
  await pi.sees(GREEN);

  for (const reload of [
    () => pi.key("ctrl+r"),
    () => pi.key("F5"),
    () => full.toolbar("⟳ reload"),
  ]) {
    const visits = web.visits().length;
    await reload();
    await until("another visit", () => web.visits().length > visits);
    assert.equal(web.visits().at(-1), "/two");
    await pi.reads("⟳ reload");
  }

  // There are no other windows to open it in.
  await pi.click(await pi.sees(RED));
  await pi.sees(YELLOW);
});

test("buttons and keys zoom a page", async ({ launch, site }) => {
  const pi = await launch(kitty);
  const web = await serve(site, { "/": page(button(RED, "")) });
  const full = await openPage(pi, web.url);
  const size = (await pi.sees(RED)).width;
  const shows = async (percent: number) => {
    await pi.reads(`  ${percent}%  `);
    await pi.until(
      `the button at ${percent}%`,
      (shot) => Math.abs((shot.box(RED)?.width ?? 0) - (size * percent) / 100) < 3,
    );
  };
  await full.toolbar("−");
  await shows(90);
  await full.toolbar("+");
  await shows(100);
  await full.toolbar("+");
  await shows(110);
  await full.toolbar("110%");
  await shows(100);
  await pi.key("ctrl+minus");
  await shows(90);
  await pi.key("ctrl+equal");
  await shows(100);
  await pi.key("ctrl+equal");
  await shows(110);
  await pi.key("ctrl+0");
  await shows(100);
});

test.for([ghosttyRegular, ghostty, kitty])(
  "Ctrl+C copies the text that is selected in a page, in $terminal $mode",
  async (setup, { launch, site }) => {
    const pi = await launch(setup);
    const web = await serve(site, {
      "/": page(
        `<p style="top: 100px; background: ${RED}; text-align: center">copy é漢😀 this</p>`,
      ),
    });
    const full = await openPage(pi, web.url);
    const text = await pi.sees(RED);
    await pi.drag(
      { x: text.left + 20, y: text.top + 14 },
      { x: text.left + text.width - 20, y: text.top + 14 },
    );
    await pi.key("ctrl+c");
    await until(
      "the text on the clipboard",
      async () => (await pi.clipboard()) === "copy é漢😀 this",
    );
    assert.ok((await pi.shot()).box(PAPER)!.width >= full.picture.width, "the page stays open");
  },
);

test("↗ browser opens the page's address, or copies it if that fails", async ({ launch, site }) => {
  const folder = await mkdtemp(join(tmpdir(), "e2e-bin-"));
  const opener = join(folder, "xdg-open");
  const opened = join(folder, "opened");
  const write = async (status: number) => {
    await writeFile(opener, `#!/bin/sh\necho "$@" >>${opened}\nexit ${status}\n`);
    await chmod(opener, 0o755);
  };
  await write(0);
  const pi = await launch({ ...kitty, env: { PATH: `${folder}:${process.env.PATH}` } });
  const web = await serve(site, { "/a": page("") });
  const url = `${web.url}/a?b=c&d=%C3%A9`;
  const full = await openPage(pi, url);
  await full.toolbar("↗ browser");
  await pi.reads("Opened in your browser");
  assert.equal(await readFile(opened, "utf8"), `${url}\n`);
  await pi.key("a");
  await pi.reads("Click, scroll, or type");
  assert.equal(await pi.clipboard(), "");
  await write(3);
  await full.toolbar("↗ browser");
  await pi.reads("Copied the address to open in your browser");
  assert.equal(await until("the address", () => pi.clipboard()), url);
});

test("without a browser to open, ↗ browser copies the address", async ({ launch, site }) => {
  const pi = await launch(ghostty);
  const web = await serve(site, { "/": page("") });
  const full = await openPage(pi, web.url);
  await pi.click(full.cell(-20, 0));
  await until("the address on the clipboard", async () => (await pi.clipboard()) === `${web.url}/`);
  await pi.click(full.cell(-9, 0));
  await pi.until("the page to close", (shot) => (shot.box(PAPER)?.width ?? 0) < full.picture.width);
});

test.for([ghostty, ghosttyRegular, kittyRegular])(
  "a chart shows its tooltip under the pointer, and Ctrl+C closes it, in $terminal $mode",
  async (setup, { launch }) => {
    const pi = await launch(setup);
    const tooltip = {
      backgroundColor: CYAN,
      borderWidth: 0,
      padding: 30,
      formatter: "x",
      transitionDuration: 0,
    };
    await pi.ask(
      "chart it",
      { tools: [["tgk_show", { chart: bars(RED, [50, 100], { tooltip }) }]] },
      { text: "There." },
    );
    const inline = await pi.sees(RED);
    await pi.key("ctrl+alt+g");
    await enlarged(pi, RED, inline);
    const { left, top, height } = await pi.sees(RED);
    await pi.move({ x: left + 40, y: top + height - 40 });
    await pi.sees(CYAN);
    await pi.move({ x: left + 40, y: top - 10 });
    await pi.gone(CYAN);
    await pi.key("ctrl+c");
    await pi.until("the chart back in place", (shot) => shot.box(RED)?.height === inline.height);
  },
);

test("other extensions hear of clicks on a chart and of what a page reports", async ({
  launch,
  site,
}) => {
  const folder = await mkdtemp(join(tmpdir(), "e2e-extension-"));
  const heard = join(folder, "heard");
  await writeFile(heard, "");
  await writeFile(
    join(folder, "listener.ts"),
    `import { appendFileSync } from "node:fs";
export default (pi) => pi.events.on("tgk:action", (action) =>
  appendFileSync(${JSON.stringify(heard)}, JSON.stringify(action) + "\\n"));`,
  );
  const actions = async (count: number) => {
    const text = await until("the other extension", async () => {
      const lines = await readFile(heard, "utf8");
      return lines.split("\n").length > count && lines;
    });
    return text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  };
  const pi = await launch({ ...ghostty, args: ["-e", join(folder, "listener.ts")] });
  await pi.ask(
    "chart it",
    { tools: [["tgk_show", { title: "Sales", chart: bars(RED, [50, 100]) }]] },
    { text: "There." },
  );
  const inline = await pi.sees(RED);
  await pi.key("ctrl+alt+g");
  await enlarged(pi, RED, inline);
  const { left, width, top } = await pi.sees(RED);
  await pi.click({ x: left + width - 40, y: top + 40 });
  const [click] = await actions(1);
  assert.equal(click.title, "Sales");
  assert.equal(click.kind, "chart");
  assert.partialDeepStrictEqual(click.data, { type: "click", name: "b1", index: 1, value: 100 });
  await pi.key("Escape");
  await pi.until("the chart back in place", (shot) => shot.box(RED)?.height === inline.height);

  const web = await serve(site, {
    "/": page(button(GREEN, `console.info('tgk:action ' + JSON.stringify({ picked: 'b' }))`)),
  });
  await openPage(pi, web.url);
  await pi.click(await pi.sees(GREEN));
  const [, report] = await actions(2);
  assert.equal(report.kind, "page");
  assert.deepEqual(report.data, { picked: "b" });
});

test("pages on other machines are shown only after the user agrees", async ({ launch, site }) => {
  const pi = await launch(kitty);
  const web = await serve(site, {
    "/": page(""),
    "/two": page("", GREEN),
    "/three": page("", YELLOW),
  });
  const remote = web.url.replace("127.0.0.1", "remote.test");
  const show: Turn = { tools: [["tgk_show", { url: `${remote}/` }]] };
  const question = async (address: string) => {
    await pi.reads(`Show page: ${remote}${address}?`);
  };
  const refused = async (requests: number) => {
    await until("the refusal", () => pi.model.requests.length === requests);
    assert.match(pi.model.result()!.text, /The user chose not to show this\./);
  };

  await pi.ask("show it", show, { text: "No." });
  await question("/");
  await pi.key("Down", "Down", "Return");
  await refused(2);
  await pi.ask("again", show, { text: "No." });
  await question("/");
  await pi.key("Escape");
  await refused(4);
  assert.deepEqual(web.visits(), []);

  await pi.ask("please", show, { text: "There." });
  await question("/");
  await pi.key("Return");
  await pi.sees(PAPER);
  const view = await shownView(pi);

  await pi.ask(
    "next",
    { tools: [["tgk_update", { view, url: `${remote}/two` }]] },
    { text: "There." },
  );
  await question("/two");
  assert.deepEqual(web.visits(), ["/"]);
  await pi.key("Down", "Return");
  await pi.sees(GREEN);
  await pi.ask(
    "last",
    { tools: [["tgk_update", { view, url: `${remote}/three` }]] },
    { text: "There." },
  );
  await pi.sees(YELLOW);
});

test("a page that the model closes goes away while it's full screen", async ({ launch, site }) => {
  const pi = await launch(kitty);
  const web = await serve(site, { "/": page("") });
  await pi.ask(
    "show it",
    { tools: [["tgk_show", { url: web.url }]] },
    { tools: [["bash", { command: `until [ -e ${pi.home}/go ]; do sleep 0.1; done` }]] },
  );
  await pi.sees(PAPER);
  const view = await shownView(pi);
  await pi.key("ctrl+alt+g");
  await FullPage.opened(pi);
  pi.model.turns.push({ tools: [["tgk_close", { view }]] }, { text: "Gone." });
  await writeFile(join(pi.home, "go"), "");
  await pi.reads("Gone.");
  await pi.gone(PAPER);
  assert.match(await pi.text(), /closed/);
});

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Options, RED, test, until, YELLOW } from "./driver.ts";
import { FullPage, page, PAPER, serve } from "./page.ts";

const modes: Options[] = [
  { terminal: "kitty", mode: "fullscreen" },
  { terminal: "kitty", mode: "regular" },
];

test.for(modes)(
  "a question waits while a page is full screen, and typing in the page doesn't answer it, in $mode mode",
  async (setup, { launch, site }) => {
    const pi = await launch(setup);
    const web = await serve(site, {
      "/": page(
        `<input style="top: 100px; background: ${RED}" onkeydown="event.key === 'Enter' && say(value)">`,
      ),
      "/two": page("", YELLOW),
    });
    const other = `${web.url.replace("127.0.0.1", "remote.test")}/two`;
    await pi.ask(
      "show it",
      { tools: [["tgk_show", { url: web.url }]] },
      { tools: [["bash", { command: `until [ -e ${pi.home}/go ]; do sleep 0.1; done` }]] },
      { tools: [["tgk_show", { url: other }]] },
      { text: "Well." },
    );
    await pi.sees(PAPER);
    await pi.key("ctrl+alt+g");
    await FullPage.opened(pi);
    await pi.click(await pi.sees(RED));
    await writeFile(join(pi.home, "go"), "");

    await pi.reads(`Show page: ${other}?  Esc to answer`);
    await pi.type("abc\n");
    await web.hears("abc");
    // Long enough for the other page to have been asked for.
    await sleep(1500);
    assert.deepEqual(web.visits(), ["/"]);

    await pi.key("Escape");
    await pi.reads(/Show, and stop asking this session/);
    await pi.key("Return");
    await pi.sees(YELLOW);
    await until("the answer", () => pi.model.requests.length === 4);
    assert.match(pi.model.result()!.text, /^Shown inline/);
  },
);

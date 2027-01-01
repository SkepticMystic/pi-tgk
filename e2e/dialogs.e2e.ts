import assert from "node:assert/strict";
import { GREEN, type Options, RED, test, YELLOW } from "./driver.ts";
import { button, FullPage, openPage, page, PAPER, serve } from "./page.ts";

// The keys and clicks that reach the footer take another way in each mode.
const modes: Options[] = [
  { terminal: "kitty", mode: "fullscreen" },
  { terminal: "kitty", mode: "regular" },
];

test.for(modes)(
  "a page's questions are answered with keys or the mouse, in $mode mode",
  async (setup, { launch, site }) => {
    const pi = await launch(setup);
    const web = await serve(site, {
      "/": page(`${button(RED, "alert('Careful.'); say('went on')")}
        ${button(GREEN, "say(confirm('Sure?'))", 200)}
        ${button(YELLOW, "say('' + prompt('Name?', 'Ada'))", 300)}`),
    });
    const full = await openPage(pi, web.url);
    const [alert, confirm, prompt] = [
      await pi.sees(RED),
      await pi.sees(GREEN),
      await pi.sees(YELLOW),
    ];

    await pi.click(alert);
    await pi.reads("Careful.");
    await pi.key("Return");
    await web.hears("went on");
    await pi.click(alert);
    await full.footer("[ Enter: Continue ]");
    await web.hears("went on");

    for (const [answer, expected] of [
      [() => pi.key("Return"), "true"],
      [() => pi.key("Escape"), "false"],
      [() => full.footer("[ Enter: OK ]"), "true"],
      [() => full.footer("[ Esc: Cancel ]"), "false"],
    ] as const) {
      await pi.click(confirm);
      await pi.reads("Sure?");
      await answer();
      await web.hears(expected);
    }

    await pi.copy("漢 Lovelace");
    await pi.click(prompt);
    await pi.reads("Name? Ada");
    await pi.key("BackSpace");
    await pi.type("é ");
    await pi.key("ctrl+shift+v");
    await pi.reads("Name? Adé 漢 Lovelace");
    await pi.key("Return");
    await web.hears("Adé 漢 Lovelace");
    await pi.click(prompt);
    await pi.reads("Name? Ada");
    await pi.key("Escape");
    await web.hears("null");
  },
);

test("closing a page answers its question with no, and doesn't ask while it's in the transcript", async ({
  launch,
  site,
}) => {
  const pi = await launch({ terminal: "kitty" });
  const web = await serve(site, {
    "/": page(`${button(RED, "say(confirm('Sure?')); setTimeout(() => say('still here'), 200)")}
      <script>setTimeout(() => say("inline " + confirm("Now?")), 200)</script>`),
  });
  await pi.ask("show it", { tools: [["tgk_show", { url: web.url }]] }, { text: "There." });
  await web.hears("inline false");
  const inline = await pi.sees(PAPER);
  await pi.key("ctrl+alt+g");
  const full = await FullPage.opened(pi);
  await pi.click(await pi.sees(RED));
  await pi.reads("Sure?");
  await full.toolbar("✕ close");
  await web.hears("false", "still here");
  await pi.until("the page back in place", (shot) => shot.box(PAPER)?.width === inline.width);
});

test("a dropdown's options are chosen with keys or the mouse", async ({ launch, site }) => {
  const pi = await launch({ terminal: "kitty" });
  const many = Array.from({ length: 40 }, (_, index) => `<option>choice ${index}</option>`);
  const web = await serve(site, {
    "/": page(`<select style="top: 100px; background: ${RED}" onchange="say(this.value)">
        <option>one<option selected>two<option disabled>none<option>three</select>
      <select style="top: 200px; background: ${YELLOW}" onchange="say(this.value)">${many.join("")}</select>`),
  });
  const full = await openPage(pi, web.url);
  const [short, long] = [await pi.sees(RED), await pi.sees(YELLOW)];
  await pi.click(short);
  assert.match(await pi.reads("2 of 3"), /one {2}two {2}three/);
  await pi.key("Down", "Return");
  await web.hears("three");
  await pi.click(short);
  await pi.reads("3 of 3");
  await full.footer("one");
  await web.hears("one");

  await pi.click(long);
  await pi.reads("1 of 40");
  await full.footer("›");
  const [, next] = /(\d+) of 40/.exec(await pi.reads(/‹.* of 40/))!;
  await full.footer("‹");
  await pi.reads(`${Number(next) - 1} of 40`);
  await pi.key("Escape");
  await pi.reads("Click, scroll, or type");
  await pi.click(long);
  await pi.reads("1 of 40");
  await pi.key("Up", "Return");
  // Only the last choice: Esc changed nothing.
  await web.hears("choice 39");
});

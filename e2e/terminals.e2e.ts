import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe } from "vite-plus/test";
import { bars, BLUE, CYAN, GREEN, type Options, RED, test, until } from "./driver.ts";
import { enlarged, solid } from "./steps.ts";

const exec = promisify(execFile);

/** `says` is what `/tgk status` has to say about the terminal, where the test can read it. */
const setups: Array<{ name: string; options: Options; says?: string }> = [
  { name: "Ghostty", options: { terminal: "ghostty" } },
  { name: "Ghostty, regular mode", options: { terminal: "ghostty", mode: "regular" } },
  {
    name: "kitty",
    options: { terminal: "kitty" },
    says: "kitty, live views over shared memory (local terminal)",
  },
  {
    name: "kitty, regular mode",
    options: { terminal: "kitty", mode: "regular" },
    says: "kitty, live views over shared memory (local terminal)",
  },
  {
    name: "tmux in kitty",
    options: { terminal: "kitty", via: "tmux", tmux: "set -g mouse on" },
    says: "kitty in tmux, live views over inline PNG (inline pixels)",
  },
  // Without its own mouse support, tmux still passes on what pi asks for.
  {
    name: "tmux in Ghostty",
    options: { terminal: "ghostty", via: "tmux", tmux: "set -g mouse off" },
    says: "Ghostty in tmux, live views over inline PNG (inline pixels)",
  },
  {
    name: "tmux in kitty, regular mode",
    options: { terminal: "kitty", via: "tmux", mode: "regular" },
    says: "kitty in tmux, live views over inline PNG (inline pixels)",
  },
  {
    name: "tmux in Ghostty, regular mode",
    options: { terminal: "ghostty", via: "tmux", mode: "regular" },
    says: "Ghostty in tmux, live views over inline PNG (inline pixels)",
  },
  {
    name: "SSH from kitty",
    options: { terminal: "kitty", via: "ssh" },
    says: "kitty, live views over inline PNG (over SSH)",
  },
  { name: "SSH from Ghostty", options: { terminal: "ghostty", via: "ssh" } },
];

const chart = bars(RED, [25, 50, 100], {
  // Solid, and without the fading and sliding that it has by default.
  tooltip: {
    backgroundColor: CYAN,
    borderWidth: 0,
    transitionDuration: 0,
    textStyle: { color: CYAN },
    extraCssText: "box-shadow: none",
  },
});

describe.for(setups)("$name", ({ options, says }) => {
  test("a chart is drawn in the transcript, and full screen it has tooltips", async ({
    launch,
  }) => {
    const pi = await launch(options);
    if (says !== undefined) {
      await pi.enter("/tgk status");
      await pi.reads(`Terminal: ${says}`);
    }
    await pi.ask(
      "chart it",
      { tools: [["tgk_show", { title: "Bars", chart, look: true }]] },
      { text: "There." },
    );
    const inline = await pi.sees(RED);
    const heights = (await pi.shot()).columns(RED, inline);
    const [first, last] = [heights[5]!, heights.at(-5)!];
    assert.ok(Math.abs(last / first - 4) < 0.15, `bars of ${first} and ${last}`);
    // The card is there before the picture for the model is.
    await until("the model to get a picture", () => pi.model.result()?.images.length === 1);

    await pi.key("ctrl+alt+g");
    const full = await enlarged(pi, RED, inline);
    await pi.move({ x: full.left + full.width - 20, y: full.y });
    await pi.sees(CYAN);

    await pi.key("Escape");
    await pi.until("the chart back in place", (shot) => shot.box(RED)?.height === inline.height);
    assert.equal(await pi.quit(), 0);
  });
});

describe.for<Options>([
  { terminal: "kitty", tmux: "set -g mouse on" },
  { terminal: "ghostty", tmux: "set -g mouse off" },
])("tmux in $terminal, fullscreen mode, $tmux", (setup) => {
  const options: Options = { ...setup, via: "tmux" };

  test("a page gets clicks and drags", async ({ launch }) => {
    const pi = await launch(options);
    await pi.ask("show it", {
      tools: [
        [
          "tgk_show",
          {
            html: solid(
              RED,
              `<script>
                const { style } = document.documentElement;
                onmousedown = () => { style.background = "${GREEN}"; };
                onmousemove = ({ buttons }) => { if (buttons === 1) style.background = "${BLUE}"; };
              </script>`,
            ),
          },
        ],
      ],
    });
    await pi.answered();
    // The first click opens the page.
    const inline = await pi.sees(RED);
    await pi.click(inline);
    await pi.until("a larger page", (shot) => (shot.box(RED)?.height ?? 0) > inline.height * 1.2);
    const full = await pi.sees(RED);
    await pi.click(full);
    await pi.sees(GREEN);
    await pi.drag(full, { x: full.x + 200, y: full.y + 100 });
    await pi.sees(BLUE);
    await pi.key("Escape");
    await pi.until("the transcript", (shot) => shot.box(BLUE)?.height === inline.height);
    // pi is told of movements only while a button is down again, as it asked for.
    const mouse = () => pi.tmux("display-message", "-p", "#{mouse_button_flag}#{mouse_all_flag}");
    assert.equal(await mouse(), "10");
  });

  test("tmux has its mouse back when pi is terminated with a chart full screen", async ({
    launch,
  }) => {
    const pi = await launch({ ...options, shell: true });
    await pi.ask("chart it", { tools: [["tgk_show", { chart }]] });
    const inline = await pi.sees(RED);
    await pi.key("ctrl+alt+g");
    await enlarged(pi, RED, inline);
    const mouse = () => pi.tmux("display-message", "-p", "#{mouse_any_flag}");
    assert.equal(await mouse(), "1");
    const [renderer] = await pi.renderers();
    const { stdout: parent } = await exec("ps", ["-o", "ppid=", "-p", String(renderer)]);
    process.kill(Number(parent), "SIGTERM");
    await pi.ended();
    assert.equal(await mouse(), "0");
  });
});

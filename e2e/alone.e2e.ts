// What is left on the machine once pi, the renderer or the terminal has ended. Nothing else may run meanwhile.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { describe } from "vite-plus/test";
import { RED, type Session, sharedFrames, type Terminal, test, until } from "./driver.ts";
import { solid } from "./steps.ts";

const exec = promisify(execFile);

// It never stops moving, so there is always a frame on its way.
const html = solid(
  RED,
  `<script>
    let count = 0;
    const draw = () => {
      count += 1;
      document.documentElement.style.background = count % 2 === 0 ? "${RED}" : "#ff2044";
      requestAnimationFrame(draw);
    };
    draw();
  </script>`,
);

async function showMovingPage(pi: Session): Promise<void> {
  await pi.ask("show it", { tools: [["tgk_show", { html }]] });
  await pi.sees(RED);
}

/** Opens the page full screen, where it gets up to 60 frames a second. */
async function enlarge(pi: Session): Promise<void> {
  const inline = await pi.sees(RED);
  await pi.key("ctrl+alt+g");
  await pi.until("a larger page", (shot) => (shot.box(RED)?.height ?? 0) > inline.height * 1.2);
}

async function goBack(pi: Session): Promise<void> {
  const full = await pi.sees(RED);
  await pi.key("Escape");
  await pi.until("the transcript", (shot) => (shot.box(RED)?.height ?? 1e4) < full.height * 0.9);
}

/** The renderer and everything it starts, in the whole container. */
async function renderers(): Promise<string[]> {
  const { stdout } = await exec("ps", ["-eo", "args=", "-ww"]);
  return stdout
    .split("\n")
    .filter((line) => /\btg serve\b|\/ladybird-|tgk-ladybird-host/.test(line));
}

/** The pi that started the renderer. */
async function piOf(session: Session): Promise<number> {
  const [renderer] = await session.renderers();
  return Number((await exec("ps", ["-o", "ppid=", "-p", String(renderer)])).stdout);
}

async function terminalOf(pi: Session): Promise<number> {
  return Number(await pi.xdotool("getwindowpid", await pi.window()));
}

const noRenderer = () => until("the renderer to end", async () => (await renderers()).length === 0);

/** Returns what lists the frames made from now on. Earlier tests may have left some. */
async function watchFrames(): Promise<() => Promise<string[]>> {
  const before = new Set(await sharedFrames());
  return async () => (await sharedFrames()).filter((name) => !before.has(name));
}

/** The terminal may still be reading the last ones. */
async function freed(frames: () => Promise<string[]>): Promise<void> {
  await until("all frames to be freed", async () => (await frames()).length === 0, 5000);
}

describe.for<Terminal>(["ghostty", "kitty"])("%s", (terminal) => {
  test("nothing is left after stopping the renderer or quitting pi", async ({ launch }) => {
    const frames = await watchFrames();
    const pi = await launch({ terminal, shell: true });
    await showMovingPage(pi);
    // Each of these gives up on frames that were made for the old size or place.
    for (let round = 0; round < 3; round += 1) {
      await enlarge(pi);
      await pi.resize(1000 + 50 * round, 800);
      await goBack(pi);
    }
    await pi.enter("/tgk stop");
    await noRenderer();
    await freed(frames);

    await enlarge(pi);
    await goBack(pi);
    assert.equal(await pi.quit(), 0);
    await noRenderer();
    await freed(frames);
  });

  test("nothing is left when pi is terminated or killed", async ({ launch }) => {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const frames = await watchFrames();
      const pi = await launch({ terminal, shell: true });
      await showMovingPage(pi);
      await enlarge(pi);
      process.kill(await piOf(pi), signal);
      await noRenderer();
      await freed(frames);
    }
  });

  test("nothing is left when the window is closed or the terminal is killed", async ({
    launch,
  }) => {
    for (const end of [
      (session: Session) => session.key("alt+F4"),
      async (session: Session) => process.kill(await terminalOf(session), "SIGKILL"),
    ]) {
      const frames = await watchFrames();
      const session = await launch({ terminal });
      await showMovingPage(session);
      await enlarge(session);
      const pi = await piOf(session);
      await end(session);
      await noRenderer();
      await until("pi to end", () => !existsSync(`/proc/${pi}`));
      await freed(frames);
    }
  });

  test("no browser is left when the renderer is killed", async ({ launch }) => {
    const pi = await launch({ terminal });
    await showMovingPage(pi);
    process.kill((await pi.renderers())[0]!, "SIGKILL");
    await noRenderer();
  });

  // The terminal frees a frame when it reads its name. Until then it's the renderer's.
  test("no frame is left that the terminal hadn't read when it's killed", async ({ launch }) => {
    const frames = await watchFrames();
    const pi = await launch({ terminal });
    await showMovingPage(pi);
    await enlarge(pi);
    const id = await terminalOf(pi);
    // Stopped, it certainly has some left to read.
    process.kill(id, "SIGSTOP");
    await until("an unread frame", async () => (await frames()).length > 0);
    process.kill(id, "SIGKILL");
    await noRenderer();
    await freed(frames);
  });
});

test("frames don't pile up in memory while the terminal is busy", async ({ launch }) => {
  const frames = await watchFrames();
  const pi = await launch({ terminal: "kitty" });
  await showMovingPage(pi);
  await enlarge(pi);
  const id = await terminalOf(pi);
  process.kill(id, "SIGSTOP");
  let most = 0;
  try {
    // More than a hundred would be made in this time.
    for (let look = 0; look < 30; look += 1) {
      await sleep(100);
      most = Math.max(most, (await frames()).length);
    }
  } finally {
    process.kill(id, "SIGCONT");
  }
  // One that's being made, one that's unread, and another each time that waiting for the terminal is given up.
  assert.ok(most >= 1 && most <= 4, `${most} frames`);
  await pi.key("Escape");
  await pi.enter("/tgk stop");
  await freed(frames);
});

test("over SSH, frames don't go through shared memory", async ({ launch }) => {
  const frames = await watchFrames();
  const pi = await launch({ terminal: "kitty", via: "ssh" });
  await showMovingPage(pi);
  await enlarge(pi);
  for (let look = 0; look < 20; look += 1) {
    assert.deepEqual(await frames(), []);
    await sleep(20);
  }
});

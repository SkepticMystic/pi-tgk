// What tests in several files have in common.

import { execFile } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Box, RED, type Session, until } from "./driver.ts";
import type { Result, Turn } from "./model.ts";
import { Shot } from "./shot.ts";

const exec = promisify(execFile);

type Call = [name: string, args: object];

/** Has the model call these tools, and returns what it got back, with the ids of the views in it. */
export async function call(pi: Session, ...tools: Call[]): Promise<Result & { views: string[] }> {
  const { requests } = pi.model;
  const answer = requests.length + 1;
  await pi.ask("go", { tools });
  await until("the tools to finish", () => requests.length > answer, 40_000);
  await pi.answered();
  const result = pi.model.result(answer)!;
  return { ...result, views: [...result.text.matchAll(/\(view (\w+)\)/g)].map(([, id]) => id!) };
}

/** The id of the view that the model last showed. */
export async function shownView(pi: Session): Promise<string> {
  return until("the view's id", () => /\(view (\w+)\)/.exec(pi.model.result()?.text ?? "")?.[1]);
}

/** A turn that goes on until `release`, so that the model's next one comes when the test is ready for it. */
export const held = (pi: Session): Turn => ({
  tools: [["bash", { command: `until [ -e ${pi.home}/go ]; do sleep 0.1; done` }]],
});

export const release = (pi: Session) => writeFile(join(pi.home, "go"), "");

/** A page of one color. */
export const solid = (color: string, more = "") =>
  `<!doctype html><style>html { background: ${color} }</style>${more}`;

/** A page in two kinds of red that never stops moving, so there is always a frame on its way. */
export const RESTLESS = solid(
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

/** An SVG of one color, 200 by 60 pixels. */
export const badge = (color: string, more = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60">${more}<rect width="200" height="60" fill="${color}"/></svg>`;

/** The ECharts option that gives `bars` another color, and that as a line for a feed. */
export const recolored = (color: string) => ({ series: [{ itemStyle: { color } }] });
export const feedLine = (color: string) => `${JSON.stringify(recolored(color))}\n`;

/** Gives kitty a light theme. */
export async function lighten(pi: Session, background: string): Promise<void> {
  const colors = [`background=${background}`, "foreground=#202020"];
  await exec("kitten", ["@", "--to", `unix:${join(pi.home, "kitty")}`, "set-colors", ...colors]);
}

/** Makes a picture of one color in the project folder. */
export async function picture(pi: Session, name: string, size: string, color: string) {
  await exec("convert", ["-size", size, `xc:${color}`, join(pi.work, name)]);
}

/** The pi that started the renderer. */
export async function piOf(pi: Session): Promise<number> {
  const [renderer] = await pi.renderers();
  return Number((await exec("ps", ["-o", "ppid=", "-p", String(renderer)])).stdout);
}

/** How many browsers the renderer has. It keeps one more than it needs, ready for the next view. */
export async function browsers(pi: Session): Promise<number> {
  const [renderer] = await pi.renderers();
  if (renderer === undefined) return 0;
  const { stdout } = await exec("ps", ["-o", "args=", "--ppid", String(renderer)]).catch(() => ({
    stdout: "",
  }));
  return stdout.split("\n").filter((line) => line.includes("tgk-ladybird-host")).length;
}

/** The pictures of a view on disk, which are what a resumed session shows. */
export async function saved(pi: Session, view: string): Promise<string[]> {
  const names = await readdir(join(pi.agent, "tgk/posters"));
  return names.filter((name) => name.startsWith(view));
}

/** Waits until the saved picture of a view has this color. The renderer writes it once the view has been still. */
export async function onDisk(pi: Session, view: string, color: string): Promise<void> {
  await until(`a ${color} picture of ${view} on disk`, async () => {
    for (const name of await saved(pi, view)) {
      const file = await readFile(join(pi.agent, "tgk/posters", name));
      // It may be half written.
      const shot = await Shot.from(file).catch(() => undefined);
      if (shot?.box(color) !== undefined) return true;
    }
    return false;
  });
}

/** Waits for a picture to be much taller than it was in the transcript, and returns where it is. */
export async function enlarged(pi: Session, color: string, inline: Box): Promise<Box> {
  // It's gone for a moment while it gets its new size.
  await pi.until(
    `a larger ${color}`,
    (shot) => (shot.box(color)?.height ?? 0) > inline.height * 1.3,
  );
  return pi.sees(color);
}

/** Opens the latest view full screen with the shortcut. */
export async function enlarge(pi: Session, color: string, inline: Box): Promise<Box> {
  await pi.key("ctrl+alt+g");
  return enlarged(pi, color, inline);
}

/** Waits for a picture to be back in the transcript, as tall as it was. */
export async function back(pi: Session, color: string, inline: Box): Promise<void> {
  await pi.until(`${color} back in place`, (shot) => shot.box(color)?.height === inline.height);
}

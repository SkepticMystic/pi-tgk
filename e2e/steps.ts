// What the tests about the transcript have in common.

import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Box, type Session, until } from "./driver.ts";
import type { Result } from "./model.ts";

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

/** A page of one color. */
export const solid = (color: string, more = "") =>
  `<!doctype html><style>html { background: ${color} }</style>${more}`;

/** Gives kitty a light theme. */
export async function lighten(pi: Session, background: string): Promise<void> {
  const colors = [`background=${background}`, "foreground=#202020"];
  await exec("kitten", ["@", "--to", `unix:${join(pi.home, "kitty")}`, "set-colors", ...colors]);
}

/** Makes a picture of one color in the project folder. */
export async function picture(pi: Session, name: string, size: string, color: string) {
  await exec("convert", ["-size", size, `xc:${color}`, join(pi.work, name)]);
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

/** Waits for a picture to be much taller than it was in the transcript, and returns where it is. */
export async function enlarged(pi: Session, color: string, inline: Box): Promise<Box> {
  // It's gone for a moment while it gets its new size.
  await pi.until(
    `a larger ${color}`,
    (shot) => (shot.box(color)?.height ?? 0) > inline.height * 1.3,
  );
  return pi.sees(color);
}

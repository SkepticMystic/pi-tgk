// Builds Kitty graphics protocol sequences. Pure functions: nothing here touches the terminal.
//
// Pictures use *virtual placements*: the pixels are uploaded once under an image id, and ordinary
// text cells (U+10EEEE plus diacritics, with the id in the foreground color) say where they appear.
// pi can therefore scroll, clip and redraw a picture like any other text.

import { DIACRITICS } from "./diacritics.ts";

const ESC = "\x1b";
const PLACEHOLDER = "\u{10EEEE}";
const CHUNK = 4096;

/** Placeholder rows and columns are numbered by diacritic, so neither can exceed this. */
export const MAX_CELLS = DIACRITICS.length;

export type Cells = { cols: number; rows: number };

export type Pixels =
  | { png: string }
  | { shm: string; format: "rgb" | "rgba"; width: number; height: number };

/** A random 24-bit id. Ids under 0x10000 are skipped because other programs tend to count up from 1. */
export function newImageId(taken: (id: number) => boolean): number {
  for (;;) {
    const id = 0x10000 + Math.floor(Math.random() * (0xffffff - 0x10000));
    if (!taken(id)) {
      return id;
    }
  }
}

/** Uploads pixels under `id` and (re)creates its virtual placement in the same command. */
export function transmit(id: number, cells: Cells, pixels: Pixels, tmux = false): string {
  // The terminal replies unless q=2, and replies would arrive as keyboard input.
  const keys = `a=T,q=2,i=${id},p=1,U=1,c=${cells.cols},r=${cells.rows}`;
  if ("shm" in pixels) {
    const depth = pixels.format === "rgba" ? 4 : 3;
    const size = pixels.width * pixels.height * depth;
    const name = Buffer.from(pixels.shm).toString("base64");
    return apc(
      `${keys},f=${depth * 8},t=s,s=${pixels.width},v=${pixels.height},S=${size}`,
      name,
      tmux,
    );
  }
  const { png } = pixels;
  if (png.length <= CHUNK) {
    return apc(`${keys},f=100`, png, tmux);
  }
  const parts: string[] = [];
  for (let at = 0; at < png.length; at += CHUNK) {
    const more = at + CHUNK < png.length ? 1 : 0;
    parts.push(
      apc(at === 0 ? `${keys},f=100,m=${more}` : `m=${more},q=2`, png.slice(at, at + CHUNK), tmux),
    );
  }
  return parts.join("");
}

/** Deletes the image and frees its data. */
export function remove(id: number, tmux = false): string {
  return apc(`a=d,d=I,i=${id},q=2`, "", tmux);
}

function apc(keys: string, payload: string, tmux: boolean): string {
  // tmux needs every ESC inside its wrapper doubled. Payloads are base64, so only the command's own two count.
  const esc = tmux ? ESC + ESC : ESC;
  const command = `${esc}_G${keys}${payload === "" ? "" : `;${payload}`}${esc}\\`;
  return tmux ? `${ESC}Ptmux;${command}${ESC}\\` : command;
}

/** The id of the image that a line of the screen shows a row of. */
export function imageIn(line: string): number | undefined {
  const at = line.indexOf(PLACEHOLDER);
  if (at < 0) {
    return undefined;
  }
  const color = [...line.slice(0, at).matchAll(/38;2;(\d+);(\d+);(\d+)/g)].at(-1);
  if (color === undefined) {
    return undefined;
  }
  const [red, green, blue] = color.slice(1).map(Number) as [number, number, number];
  return (red << 16) | (green << 8) | blue;
}

/** The text rows that display image `id`, clipped to `maxCols`. */
export function placeholderRows(id: number, cells: Cells, maxCols = cells.cols): string[] {
  const cols = Math.min(cells.cols, maxCols, MAX_CELLS);
  const rows = Math.min(cells.rows, MAX_CELLS);
  if (cols <= 0) {
    return [];
  }
  const color = `${ESC}[38;2;${(id >> 16) & 255};${(id >> 8) & 255};${id & 255}m`;
  // Every cell names its own row and column, so a row stays correct if something is drawn over part of it.
  return Array.from({ length: rows }, (_, row) => {
    let line = color;
    for (let col = 0; col < cols; col += 1) {
      line += PLACEHOLDER + DIACRITICS[row] + DIACRITICS[col];
    }
    return `${line}${ESC}[39m`;
  });
}

// Screenshots, and where colors are in them.

import { execFile, type ExecFileOptions } from "node:child_process";
import type { Box } from "./driver.ts";

const MAX_BYTES = 64 * 1024 * 1024;
/** How far red, green and blue may each be from a color that still counts as the same. */
const TOLERANCE = 10;

export class Shot {
  readonly width: number;
  readonly height: number;
  /** Three bytes for each pixel. */
  readonly data: Buffer;

  constructor(width: number, height: number, data: Buffer) {
    this.width = width;
    this.height = height;
    this.data = data;
  }

  static async take(env: NodeJS.ProcessEnv): Promise<Shot> {
    return Shot.#read(await run("import", ["-window", "root", "-depth", "8", "ppm:-"], { env }));
  }

  /** Reads a picture in any format, such as one the model got. */
  static async from(picture: Buffer): Promise<Shot> {
    return Shot.#read(await run("convert", ["-", "-depth", "8", "ppm:-"], {}, picture));
  }

  static async save(env: NodeJS.ProcessEnv, file: string): Promise<void> {
    await run("import", ["-window", "root", file], { env });
  }

  static #read(ppm: Buffer): Shot {
    const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.toString("latin1", 0, 40));
    if (header === null) throw new Error("Not a picture");
    return new Shot(Number(header[1]), Number(header[2]), ppm.subarray(header[0].length));
  }

  pixel(x: number, y: number): string {
    const at = (Math.round(y) * this.width + Math.round(x)) * 3;
    return `#${this.data.subarray(at, at + 3).toString("hex")}`;
  }

  /**
   * The smallest box around every pixel of this color, give or take a little, or undefined if there are fewer
   * than `least`. Smoothed edges don't count, so a box can be a pixel smaller than what was drawn.
   */
  box(color: string, least = 40): Box | undefined {
    const [red, green, blue] = Buffer.from(color.slice(1), "hex") as unknown as [
      number,
      number,
      number,
    ];
    const { data, width, height } = this;
    let [left, top, right, bottom, count] = [width, height, -1, -1, 0];
    for (let y = 0, at = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1, at += 3) {
        if (
          Math.abs(data[at]! - red) <= TOLERANCE &&
          Math.abs(data[at + 1]! - green) <= TOLERANCE &&
          Math.abs(data[at + 2]! - blue) <= TOLERANCE
        ) {
          count += 1;
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          bottom = y;
        }
      }
    }
    if (count < least) return undefined;
    return {
      left,
      top,
      width: right - left + 1,
      height: bottom - top + 1,
      x: (left + right) / 2,
      y: (top + bottom) / 2,
      count,
    };
  }

  /** How many pixels of each column in `box` have the color: the heights of its bars, for instance. */
  columns(color: string, box: Box): number[] {
    return Array.from({ length: box.width }, (_, index) => {
      const column = new Shot(1, box.height, Buffer.alloc(box.height * 3));
      for (let y = 0; y < box.height; y += 1) {
        const at = ((box.top + y) * this.width + box.left + index) * 3;
        this.data.copy(column.data, y * 3, at, at + 3);
      }
      return column.box(color, 1)?.count ?? 0;
    });
  }
}

function run(
  command: string,
  args: string[],
  options: ExecFileOptions,
  input?: Buffer,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { ...options, encoding: "buffer", maxBuffer: MAX_BYTES },
      (error, stdout) => (error ? reject(error) : resolve(stdout as Buffer)),
    );
    child.stdin!.end(input);
  });
}

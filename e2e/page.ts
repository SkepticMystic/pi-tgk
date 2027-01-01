// Pages that tell the test what happens to them, and the full-screen view around them.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BLUE, type Box, type Point, type Session, type Site, until } from "./driver.ts";
import type { Turn } from "./model.ts";

const exec = promisify(execFile);
export const PAPER = BLUE;

/** A page on paper of one color. Its scripts call `say` to tell the test what happened. */
export const page = (body: string, paper = PAPER) => `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; min-height: 100vh; background: ${paper}; font: 20px sans-serif }
  body > *, form > * { position: absolute; left: 100px; width: 300px; height: 80px; margin: 0; border: 0 }
</style><script>
  // One after the other, or they could arrive in another order.
  let said = Promise.resolve();
  const say = (what) => {
    said = said.then(() => fetch("/said?" + encodeURIComponent(what), { method: "POST" }));
  };
</script>${body}`;

export const button = (color: string, script: string, top = 100) =>
  `<button style="top: ${top}px; background: ${color}" onclick="${script}"></button>`;

/** Serves pages, and listens to what they say. */
export async function serve(
  site: (pages: Parameters<typeof Site.start>[0]) => Promise<Site>,
  pages: Record<string, string>,
) {
  const said: string[] = [];
  const { url, visits } = await site({
    ...pages,
    "/said": ({ search }, response) => {
      said.push(decodeURIComponent(search.slice(1)));
      response.end();
    },
  });
  return {
    url,
    /** The pages that were asked for. */
    visits: () => visits.filter((visit) => !visit.startsWith("/said?")),
    /** The next thing that a page says. */
    next: async () => {
      await until("the page to say something", () => said.length > 0);
      return said.shift()!;
    },
    /** Waits until pages have said exactly this since the last time. */
    hears: async (...words: string[]) => {
      await until(
        () => `the page to say ${JSON.stringify(words)} instead of ${JSON.stringify(said)}`,
        () => said.length >= words.length,
      );
      assert.deepEqual(said.splice(0), words);
    },
  };
}

/** The full-screen view of a page: its toolbar, the picture below that, and the footer. */
export class FullPage {
  readonly #pi: Session;
  readonly picture: Box;
  readonly cols: number;
  readonly rows: number;

  private constructor(pi: Session, picture: Box, rows: number, cols: number) {
    this.#pi = pi;
    this.picture = picture;
    this.rows = rows;
    this.cols = cols;
  }

  /** Waits until the page fills the window. A click before that would land somewhere else on it. */
  static async opened(pi: Session, paper = PAPER): Promise<FullPage> {
    const picture = await until("the page to fill the window", async () => {
      const box = await pi.sees(paper);
      const { height, width } = await pi.shot();
      return box.height > height * 0.85 && box.width > width * 0.85 && box;
    });
    const [shell] = await pi.processes(/\/bin\/bash \S+\/pi\.sh$/);
    const { stdout: tty } = await exec("ps", ["-o", "tty=", "-p", String(shell)]);
    const { stdout: size } = await exec("stty", ["-F", `/dev/${tty.trim()}`, "size"]);
    const [rows, cols] = size.split(" ").map(Number);
    return new FullPage(pi, picture, rows!, cols!);
  }

  /** The middle of a cell. Negative numbers count from the right or the bottom. */
  cell(col: number, row: number): Point {
    const { left, top, width, height } = this.picture;
    // The picture leaves a row for the toolbar and one for the footer.
    const tall = height / (this.rows - 2);
    return {
      x: left + ((col < 0 ? this.cols + col : col) + 0.5) * (width / this.cols),
      y: top + ((row < 0 ? this.rows + row : row) - 0.5) * tall,
    };
  }

  /** Clicks a button above the picture. Like `footer`, it needs a terminal that can be read. */
  async toolbar(label: string): Promise<void> {
    await this.#press(label, 0);
  }

  /** Clicks a button below the picture. */
  async footer(label: string): Promise<void> {
    await this.#press(label, this.rows - 1);
  }

  async #press(label: string, row: number): Promise<void> {
    const col = await until(`a button ${label}`, async () => {
      const at = (await this.#pi.text()).split("\n")[row]?.indexOf(label) ?? -1;
      return at >= 0 && { at };
    });
    await this.#pi.click(this.cell(col.at, row));
  }
}

/** Has the model show a page, and opens it full screen. `after` is what the model does next. */
export async function openPage(
  pi: Session,
  url: string,
  after: Turn[] = [{ text: "There." }],
): Promise<FullPage> {
  await pi.ask("show it", { tools: [["tgk_show", { url }]] }, ...after);
  await pi.sees(PAPER);
  await pi.key("ctrl+alt+g");
  return FullPage.opened(pi);
}

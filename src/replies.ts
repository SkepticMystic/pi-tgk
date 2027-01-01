// Draws ```echarts and ```tgk code blocks in the model's replies as live views.
//
// pi lets an extension rewrite a reply's Markdown but not put a component in it. A picture here is ordinary text,
// though, so its rows go in as inline code, as pi's own Mermaid diagrams do. pi keeps the lines it made from a
// reply, so when a view changes what it takes to draw it, everything has to be drawn again.

import { hash } from "node:crypto";
import type { MarkdownTransformContext, Theme } from "@earendil-works/pi-coding-agent";
import { Marked, type Tokens } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { heading } from "./card.ts";
import { placeholderRows } from "./kitty.ts";
import type { Screen } from "./screen.ts";
import { printable, type ShowInput, type Wanted, wantedFrom } from "./specs.ts";
import { type Host, needsApproval, showParameters } from "./tools.ts";
import type { View } from "./views.ts";

/** Skips the parsing for replies without such a block, which is nearly all of them. */
const MENTIONED = /(?:`{3}|~{3})[ \t]*(?:echarts|tgk)\b/i;
const CLOSED = /\n {0,3}(?:`{3,}|~{3,})[ \t]*(\n*)$/;
/** Lets events that come together cause one redraw. */
const REFRESH_MS = 50;

export type RepliesOptions = {
  host: Host;
  screen: Screen;
  shortcut: string;
  cwd: () => string;
  theme: () => Theme | undefined;
};

export class Replies {
  readonly #options: RepliesOptions;
  readonly #parser = new Marked();
  /** The views in replies, with the Markdown last drawn for each and the width it was for. */
  readonly #drawn = new Map<View, { text: string; width: number }>();
  #refreshing = false;
  /** Whether a block was left as it is because it couldn't be drawn, or needed approval. */
  #missed = false;
  /** What was wrong with each block that couldn't be drawn, until the model has been told. */
  readonly #undrawn = new Map<string, string | undefined>();

  constructor(options: RepliesOptions) {
    this.#options = options;
    options.host.views.onChange = (view) => {
      const drawn = this.#drawn.get(view);
      const theme = this.#options.theme();
      if (drawn && theme && this.#draw(view, drawn.width, theme) !== drawn.text) {
        this.#refresh();
      }
    };
  }

  transform(markdown: string, context: MarkdownTransformContext): string {
    if (!MENTIONED.test(markdown)) {
      return markdown;
    }
    const theme = this.#options.theme();
    if (!this.#options.screen.canDraw || theme === undefined) {
      this.#missed = true;
      return markdown;
    }
    // Only the blocks matter here, and this runs for every piece of a reply that arrives, so skip the text in them.
    const lexer = new this.#parser.Lexer(this.#parser.defaults);
    const tokens = lexer.blockTokens(markdown.replace(/\r\n?/g, "\n"), lexer.tokens);
    let out = "";
    tokens.forEach((token, index) => {
      const last = index === tokens.length - 1;
      const block =
        token.type === "code" ? this.#block(token as Tokens.Code, last, context, theme) : "";
      if (block === "") {
        out += token.raw;
        return;
      }
      // Without blank lines around them, the rows would join the paragraphs next to them.
      const gap = out === "" || out.endsWith("\n\n") ? "" : out.endsWith("\n") ? "\n" : "\n\n";
      out += gap + block + (last ? "" : "\n\n");
    });
    return out;
  }

  /** The Markdown to show instead of a code block, or '' to leave it alone. */
  #block(
    token: Tokens.Code,
    last: boolean,
    context: MarkdownTransformContext,
    theme: Theme,
  ): string {
    const language = token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase();
    if (language !== "echarts" && language !== "tgk") {
      return "";
    }
    const closed = CLOSED.exec(token.raw);
    // While it streams, a fence at the very end may still be growing.
    if (closed === null || (context.isStreaming && last && closed[1] === "")) {
      return context.isStreaming ? codeSpan(theme.fg("dim", "◆ preparing a view…")) : "";
    }
    let wanted: Wanted;
    try {
      wanted = wantedFrom(inputFrom(language, token.text), this.#options.cwd());
    } catch (error) {
      const { message } = error as Error;
      // The model knows about those from an earlier session, which have an id.
      if (context.messageId === undefined && !this.#undrawn.has(token.raw)) {
        this.#undrawn.set(token.raw, message);
      }
      return problem(token, message, theme);
    }
    const { views } = this.#options.host;
    if (needsApproval(this.#options.host, wanted.spec.url)) {
      this.#missed = true;
      return "";
    }
    // The same block always gets the same id, so that a resumed session finds its picture and knows if it was closed.
    // The view follows the file it names. Sessions saved by 0.1.4 have ids made with the empty string.
    const id = `r${hash("sha256", JSON.stringify([wanted, ""]), "hex").slice(0, 16)}`;
    const width = context.availableWidth;
    const view =
      views.get(id) ?? views.restore(id, wanted, views.posterCells(id, width, wanted.height));
    views.fitInline(view, width);
    // Only messages from an earlier session, or drawn again from the saved one, have an id.
    if (context.messageId === undefined && view.status === "asleep") {
      views.expect(view);
      // The model gets no answer about this one, so it has yet to hear of any error.
      view.told = new Set();
      void this.#run(view);
    }
    views.ensureDrawn(view);
    const text = this.#draw(view, width, theme);
    this.#drawn.set(view, { text, width });
    return view.failure === undefined ? text : problem(token, view.failure, theme);
  }

  /** What was wrong with blocks that couldn't be drawn, each only once. */
  takeUndrawn(): string[] {
    const news = [...this.#undrawn].filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    );
    for (const [block] of news) {
      this.#undrawn.set(block, undefined);
    }
    return news.map(([, why]) => why);
  }

  async #run(view: View): Promise<void> {
    const { views } = this.#options.host;
    try {
      await views.using(view, async () => {
        await views.run(view);
        await views.settle(view);
      });
    } catch (error) {
      views.fail(view, error as Error);
    }
  }

  #draw(view: View, width: number, theme: Theme): string {
    if (view.failure !== undefined) {
      return view.failure;
    }
    const options = { ...this.#options, view, theme };
    const cells = view.cells.inline;
    const rows = cells === undefined ? [] : placeholderRows(view.images.inline, cells, width);
    const title = printable(view.title ?? "").replace(/\s+/g, " ");
    // Two spaces at the end of a line keep the next one from joining it.
    return [heading(options, title, width, true), ...rows].map(codeSpan).join("  \n");
  }

  /** Draws the blocks that were left as they are, if that may be possible now. */
  retry(): void {
    if (this.#missed && this.#options.screen.canDraw) {
      this.#missed = false;
      this.#refresh();
    }
  }

  #refresh(): void {
    if (this.#refreshing) {
      return;
    }
    this.#refreshing = true;
    setTimeout(() => {
      this.#refreshing = false;
      // Replies that are still in the transcript come back when it's drawn. One that has gone would otherwise
      // never catch up with its view, and cause this again and again.
      this.#drawn.clear();
      this.#options.screen.refresh();
    }, REFRESH_MS).unref();
  }

  /** Sends pictures again after pi switches between its regular and fullscreen modes. */
  ensureDrawn(): void {
    for (const view of this.#drawn.keys()) {
      this.#options.host.views.ensureDrawn(view);
    }
  }
}

function inputFrom(language: "echarts" | "tgk", source: string): ShowInput {
  if (language === "echarts") {
    return { chart: source };
  }
  const input: unknown = JSON.parse(source);
  if (!Value.Check(showParameters, input)) {
    throw new Error("A tgk block must hold the same JSON as tgk_show takes.");
  }
  return input as ShowInput;
}

/** The block as written, and what's wrong with it. */
function problem(token: Tokens.Code, message: string, theme: Theme): string {
  const line = `✗ ${printable(message).replace(/\s+/g, " ")}`;
  return `${token.raw.trimEnd()}\n\n${codeSpan(theme.fg("error", line))}`;
}

/** Inline code keeps spaces and symbols as they are. The fence has to be longer than any run of backticks inside. */
function codeSpan(line: string): string {
  const longest = Math.max(0, ...[...line.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${line}${fence}`;
}

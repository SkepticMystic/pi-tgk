// Validates what to show and works out how big it should be.
//
// The function-in-JSON check, the sizing rules and SVG titles follow tgk-claude (MIT); see THIRD_PARTY_NOTICES.md.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { type Cells, MAX_CELLS } from "./kitty.ts";

export type ViewKind = "chart" | "page" | "html" | "svg" | "image";

/** Exactly one of chart, url, html, svg or image. `withClicks` and `withBodyColor` say what the renderer gets instead. */
export type Spec = {
  chart?: Record<string, unknown> | string;
  feed?: string;
  url?: string;
  html?: string;
  svg?: string;
  image?: string;
  zoom?: number;
};

export type Wanted = { spec: Spec; kind: ViewKind; title?: string; height?: number };

export type ShowInput = Spec & { title?: string; height?: number; look?: boolean };

/** Starts a console message that says what the user did in a view. JSON follows. */
export const ACTION = "tgk:action ";

// An unnamed series has a name that starts with a NUL.
const REPORT_CLICKS = `myChart.on("click", (p) => {
  const series = /^\\0|^series\\0/.test(p.seriesName) ? undefined : p.seriesName;
  try {
    console.info(${JSON.stringify(ACTION)} + JSON.stringify({
      type: "click", component: p.componentType, series, seriesIndex: p.seriesIndex,
      name: p.name, index: p.dataIndex, value: p.value,
    }));
  } catch {}
});`;

/** Makes a chart say what was clicked. One that is JSON can't, so every chart goes to the renderer as JavaScript. */
export function withClicks(spec: Spec): Spec {
  const { chart } = spec;
  if (chart === undefined) {
    return spec;
  }
  // JSON.parse is faster than a literal for large values, and keeps a key called __proto__ an ordinary one.
  const source =
    typeof chart === "string"
      ? chart
      : `option = JSON.parse(${JSON.stringify(JSON.stringify(chart))});`;
  return { ...spec, chart: `${source}\n;${REPORT_CLICKS}` };
}

// A browser spreads the color of `body` over the page only if the root element has none, and the renderer gives it the
// terminal's. This takes that away while `body` has one, also if that comes later, from a script or another class.
// The rule is as weak as the renderer's own, which comes before it, so a color that the document gives its root stays.
// Without one, a body that lets something through would show the browser's own color, so it gets the terminal's mixed in.
// That's a second rule, which must not count when the document's colors are read, nor be what a transition starts from.
const BODY_COLOR = `<style>:where(:root) { background: none }</style><script>{
  const style = document.currentScript.previousElementSibling;
  style.disabled = true;
  const setRule = (rule) => {
    if (style.sheet.cssRules.length > 1) style.sheet.deleteRule(1);
    if (rule) style.sheet.insertRule(rule, 1);
  };
  const still = ":root, :root > body { transition: none !important }";
  const look = (element) => {
    const { backgroundColor: color, backgroundImage: image } = getComputedStyle(element);
    const [, solid, alpha] =
      /^(rgba[(].+), ([0-9.]+)[)]$/.exec(color) ?? /^(.+) [/] ([0-9.]+)[)]$/.exec(color) ?? [];
    const share = alpha === undefined ? 1 : Number(alpha);
    return { solid: solid + ")", share, empty: share === 0 && image === "none" };
  };
  const check = () => {
    if (style.sheet.cssRules.length > 1) setRule(still);
    const { solid, share, empty } = look(document.body);
    if (empty || share === 1) {
      setRule();
      style.disabled = empty;
      return;
    }
    style.disabled = false;
    setRule(still);
    const mixed = "color-mix(in srgb, " + solid + " " + share * 100 + "%, var(--tgk-background))";
    setRule(
      look(document.documentElement).empty &&
        ":root > body { background-color: " + mixed + " !important; transition: none !important }",
    );
  };
  addEventListener("load", check);
  addEventListener("transitionend", check);
  addEventListener("DOMContentLoaded", () => {
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.head, { childList: true, characterData: true, subtree: true });
    observer.observe(document.body, { attributes: true });
    observer.observe(document.documentElement, { attributes: true });
  });
}</script>`;

/** Lets the color of an HTML document's body fill the view, as in any browser. */
export function withBodyColor(spec: Spec): Spec {
  const { html } = spec;
  if (html === undefined) {
    return spec;
  }
  // Where the renderer looks for the head, and what it makes of a document without one.
  const start = /<head>/i.exec(html) ?? /<html[^>]*>/i.exec(html);
  if (start === null) {
    const head = `<head><meta charset="utf-8">${BODY_COLOR}</head>`;
    return { ...spec, html: `<!doctype html><html>${head}<body>${html}</body></html>` };
  }
  const at = start.index + start[0].length;
  return { ...spec, html: html.slice(0, at) + BODY_COLOR + html.slice(at) };
}

const SOURCES = ["chart", "url", "html", "svg", "image"] as const;

export const KIND_NAMES: Record<ViewKind, string> = {
  chart: "Chart",
  page: "Page",
  html: "HTML",
  svg: "SVG",
  image: "Image",
};

/** Images and SVGs show at their natural size; charts and pages fill the space they're given. */
export function keepsOwnSize(kind: ViewKind): kind is "image" | "svg" {
  return kind === "image" || kind === "svg";
}

export function isPage(kind: ViewKind): boolean {
  return kind === "page" || kind === "html";
}

/** Checks tool input and resolves its paths. Throws an error the model can act on. */
export function wantedFrom(input: ShowInput, cwd: string): Wanted {
  const given = SOURCES.filter((key) => input[key] !== undefined && input[key] !== null);
  const source = given[0];
  if (source === undefined || given.length > 1) {
    throw new Error(
      source === undefined
        ? "Provide one thing to show: chart, url, html, svg, or image."
        : `Provide only one thing to show, not ${given.join(" and ")}.`,
    );
  }
  const height = input.height;
  const title = input.title?.trim() || undefined;
  if (source === "chart") {
    const chart = typeof input.chart === "string" ? chartFrom(input.chart) : input.chart;
    if (chart === undefined || chart === "" || Array.isArray(chart)) {
      throw new Error(
        "chart must be an ECharts option object, or JavaScript that assigns `option`.",
      );
    }
    if (typeof chart === "object") {
      rejectFunctionText(
        chart,
        "chart",
        "pass the whole chart as a JavaScript string that assigns `option`",
      );
    }
    const feed = input.feed?.trim() ? localPath(input.feed, cwd) : undefined;
    return { spec: { chart, feed }, kind: "chart", title: title ?? chartTitle(chart), height };
  }
  const value = input[source];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${source} must be a non-empty string.`);
  }
  if (source === "image") {
    const image = localPath(value, cwd);
    return {
      spec: { image },
      kind: /\.svg$/i.test(image) ? "svg" : "image",
      title: title ?? baseName(image),
      height,
    };
  }
  if (source === "svg") {
    return { spec: { svg: value }, kind: "svg", title: title ?? titleIn(value, SVG_TITLE), height };
  }
  const { zoom } = input;
  if (source === "html") {
    return {
      spec: { html: value, zoom },
      kind: "html",
      title: title ?? titleIn(value, HTML_TITLE),
      height,
    };
  }
  const url = pageAddress(value.trim(), cwd);
  const name = hostOf(url) || baseName(value.trim().replace(/^@|[?#].*$/gs, ""));
  return { spec: { url, zoom }, kind: "page", title: title ?? name, height };
}

const HEIGHT = /(?:^|\s)--height(?:[\s=]+(\S+))?(?=\s|$)/;

/** What `/tgk <argument>` shows: an address, an image, an HTML file, or a chart file, with an optional `--height`. */
export function wantedFromArgument(
  raw: string,
  cwd: string,
  readText: (path: string) => string,
): Wanted {
  const flag = HEIGHT.exec(raw);
  if (flag !== null && !/^[1-9]\d*$/.test(flag[1] ?? "")) {
    throw new Error("--height needs a number of rows, such as --height 20.");
  }
  const height = flag === null ? undefined : Number(flag[1]);
  const argument = raw.replace(HEIGHT, "").trim();
  if (argument === "") {
    throw new Error("Name a file or URL to show.");
  }
  const extension = /\.([a-z0-9]+)$/i.exec(argument)?.[1]?.toLowerCase() ?? "";
  if (!hasScheme(argument)) {
    if (extension === "json" || extension === "js") {
      const path = localPath(argument, cwd);
      const text = readText(path);
      const chart = extension === "json" ? chartFromJson(text, baseName(path)) : text;
      return wantedFrom({ chart, title: baseName(path), height }, cwd);
    }
    if (IMAGES.has(extension)) {
      return wantedFrom({ image: argument, height }, cwd);
    }
  }
  return wantedFrom({ url: argument, height }, cwd);
}

function chartFromJson(text: string, name: string): Record<string, unknown> {
  let chart: unknown;
  try {
    chart = JSON.parse(text);
  } catch (error) {
    throw new Error(`${name} isn't valid JSON: ${(error as Error).message}`);
  }
  if (typeof chart !== "object" || chart === null || Array.isArray(chart)) {
    throw new Error(`${name} must hold an ECharts option object.`);
  }
  return chart as Record<string, unknown>;
}

const IMAGES = new Set(
  "png apng jpg jpeg jfif gif webp avif heic heif bmp ico tif tiff jxl qoi tga svg".split(" "),
);

/** Resolves a path as the user or model wrote it: `~`, a leading `@`, or relative to `cwd`. */
export function localPath(raw: string, cwd: string): string {
  const path = raw.trim().replace(/^@/, "");
  if (path === "~" || path.startsWith("~/")) {
    return join(homedir(), path.slice(1));
  }
  return isAbsolute(path) ? path : resolve(cwd, path);
}

function hasScheme(text: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
}

// Local files become file: URLs, which can carry a query or fragment. A missing one then loads as an
// error page, where the renderer never answers for a bare path that doesn't exist.
function pageAddress(address: string, cwd: string): string {
  if (hasScheme(address)) {
    // Written as the renderer reports it, to tell whether the page is still there.
    return /^file:/i.test(address) && URL.canParse(address) ? new URL(address).href : address;
  }
  const exists = existsSync(localPath(address, cwd));
  const name = exists ? address : address.replace(/[?#].*$/s, "");
  const first = name.split("/", 1)[0] ?? "";
  // "example.com/x.html" is an address unless there is such a file; "x.html" and "docs/x.html" are files.
  const host =
    /^localhost$|:/i.test(first) ||
    (/[^.]\.[^.]/.test(first) && (first !== name || !/\.x?html?$/i.test(name)));
  const local =
    exists || /^(?:@|~\/|\.{0,2}\/)/.test(name) || !host || existsSync(localPath(name, cwd));
  return local ? pathToFileURL(localPath(name, cwd)).href + address.slice(name.length) : address;
}

/** False when a page comes from this machine: a local file, localhost, or a loopback address. */
export function isRemote(url: string): boolean {
  if (isAbsolute(url) || url.startsWith("file:")) {
    return false;
  }
  let host: string;
  try {
    host = new URL(hasScheme(url) ? url : `http://${url}`).hostname;
  } catch {
    return true;
  }
  return !(
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127(?:\.\d+){3}$/.test(host)
  );
}

function hostOf(url: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url)?.[1] ?? "";
}

function baseName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

function chartFrom(text: string): Record<string, unknown> | string {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : text.trim();
  } catch {
    return text.trim();
  }
}

function chartTitle(chart: Record<string, unknown> | string): string | undefined {
  if (typeof chart === "string") {
    return undefined;
  }
  const first = [chart.title].flat()[0] as { text?: unknown } | undefined;
  return typeof first?.text === "string" ? first.text.trim() || undefined : undefined;
}

const HTML_TITLE = /<title[^>]*>([^<]{1,200})<\/title>/i;
// Only a title directly inside <svg> names the picture; on a shape, it's a tooltip. No two parts of the
// pattern before <svg> can match the same text, so one without a title fails fast.
const SVG_TITLE =
  /^(?:\s|<\?(?:(?!\?>)[^])*\?>|<!--(?:(?!-->)[^])*-->|<!DOCTYPE[^>[]*(?:\[[^\]]*\][^>]*)?>)*<svg\b[^>]*>\s*<title[^>]*>([^<]{1,200})<\/title>/i;

function titleIn(markup: string, pattern: RegExp): string | undefined {
  // Titles come first in both formats; a short prefix avoids scanning large documents.
  return pattern.exec(markup.slice(0, 4096))?.[1]?.trim() || undefined;
}

/**
 * JSON can't hold functions. A model that writes `"formatter": "(v) => v + 'ms'"` gets a chart that
 * looks fine and breaks on hover, so catch it before rendering.
 */
export function rejectFunctionText(value: unknown, root: string, instead: string): void {
  const path = functionAt(value, "");
  if (path !== undefined) {
    throw new Error(
      `${root}${path} is a JavaScript function written as a JSON string, which ECharts can't call. ` +
        `Use a string template such as "{b}: {c}", or ${instead}.`,
    );
  }
}

// No two parts next to each other can match the same text, so a long value that isn't a function fails fast.
const FUNCTION =
  /^\s*(?:async\s+)?(?:function(?:\s+[\w$]+)?\s*\([^)]*\)\s*\{|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
const CALLBACKS = new Set([
  "formatter",
  "valueFormatter",
  "labelFormatter",
  "optionToContent",
  "contentToOption",
  "renderItem",
  "color",
  "symbol",
  "symbolSize",
  "symbolRotate",
  "symbolOffset",
  "position",
  "sort",
  "interval",
  "min",
  "max",
  "labelLayout",
  "animationDelay",
  "animationDuration",
  "animationDelayUpdate",
  "animationDurationUpdate",
]);

function functionAt(value: unknown, key: string): string | undefined {
  if (typeof value === "string") {
    // Elsewhere, text such as "React => Vue" is a legitimate label.
    return CALLBACKS.has(key) && FUNCTION.test(value) ? "" : undefined;
  }
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  for (const name in value) {
    const found = functionAt(
      (value as Record<string, unknown>)[name],
      Array.isArray(value) ? key : name,
    );
    if (found !== undefined) {
      return `${Array.isArray(value) ? `[${name}]` : `.${name}`}${found}`;
    }
  }
  return undefined;
}

const MIN_ROWS = 6;
const ROWS_KEPT = 9;
const MOST_OF_SCREEN = 0.72;
// Height as a share of width, in pixels.
const ASPECT = { chart: 0.38, page: 0.5, html: 0.5 } as const;

/** The box to ask for in the transcript. Images and SVGs treat it as a maximum. */
export function inlineCells(
  wanted: Wanted,
  width: number,
  screenRows: number,
  cell: { width: number; height: number },
): Cells {
  const cols = Math.min(width, MAX_CELLS);
  if (wanted.height !== undefined) {
    return { cols, rows: clamp(Math.round(wanted.height), 2, Math.max(2, screenRows - 4)) };
  }
  const most = Math.max(
    MIN_ROWS,
    Math.min(screenRows - ROWS_KEPT, Math.round(screenRows * MOST_OF_SCREEN)),
  );
  if (keepsOwnSize(wanted.kind)) {
    return { cols, rows: most };
  }
  return {
    cols,
    rows: clamp(
      Math.round((cols * cell.width * ASPECT[wanted.kind]) / cell.height),
      MIN_ROWS,
      most,
    ),
  };
}

export function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** Titles, messages and errors come from pages, so they must not reach the terminal as escape sequences. */
export function printable(text: string): string {
  return replaceControlCharacters(text);
}

/** The same, on one line. */
export function oneLine(text: string): string {
  return printable(text).replace(/\s+/g, " ");
}

// Tells which local file a view shows, and when that file has changed.

import { type Stats, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Spec } from "./specs.ts";

/** The local image or page a view shows. A feed isn't one: the renderer follows it itself. */
export function fileOf({ image, url }: Spec): string | undefined {
  try {
    return url?.startsWith("file:") ? fileURLToPath(url) : image;
  } catch {
    // Not a path on this machine.
    return undefined;
  }
}

/** Tells versions of a file apart. */
export const versionOf = (info: Stats | undefined): string =>
  info === undefined ? "missing" : `${info.mtimeMs} ${info.size}`;

/** The version of the file a view shows, or nothing if it doesn't show one. */
export function fileVersion(spec: Spec): string {
  const file = fileOf(spec);
  try {
    return file === undefined ? "" : versionOf(statSync(file));
  } catch {
    return versionOf(undefined);
  }
}

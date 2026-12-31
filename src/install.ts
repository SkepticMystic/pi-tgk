// Finds a `tg` binary, or downloads the pinned tgk release and checks its SHA-256 before unpacking.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream, type Stats } from "node:fs";
import { access, mkdir, mkdtemp, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { homedir, release, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { speaksProtocol } from "./renderer.ts";

const run = promisify(execFile);

// To update: change the version and copy both digests from the release's SHA256SUMS.
export const TGK_VERSION = "0.2.0";

export type Package = { name: string; archive: string; sha256: string };

export const PACKAGES: Readonly<Record<string, Package>> = {
  "darwin-arm64": {
    name: `tgk-${TGK_VERSION}-macos-arm64`,
    archive: `tgk-${TGK_VERSION}-macos-arm64.zip`,
    sha256: "6f3d2fa253b29529174c060bc193767d280039ae42d11a9e31abdc7dedd35d44",
  },
  "linux-x64": {
    name: `tgk-${TGK_VERSION}-linux-x86_64`,
    archive: `tgk-${TGK_VERSION}-linux-x86_64.tar.gz`,
    sha256: "b2ec90f67a7fba18fb4f71813334d36d8ea070726868f2d1a15c0413aac9a02a",
  },
};

const RELEASES = "https://github.com/terminal-graphics/tgk/releases/download";
const SOURCE = "https://github.com/terminal-graphics/tgk#building-from-source";
const MIN_GLIBC = "2.39";
// Darwin 24 is macOS 15.
const MIN_DARWIN = 24;
const STALL_MS = 60_000;
const UNPACK_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const UNUSED_DAYS = 14;

export type FindOptions = {
  tgPath: string;
  install: "auto" | "never";
  /** Where downloaded releases live. */
  home: string;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  /** For tests. */
  releases?: string;
  packages?: Readonly<Record<string, Package>>;
};

export type Found = { path: string; from: "setting" | "PATH" | "download" };

export async function findTg(options: FindOptions): Promise<Found> {
  const named = options.tgPath.trim();
  if (named !== "") {
    const path = named.startsWith("~/") ? join(homedir(), named.slice(2)) : named;
    if (!isAbsolute(path)) {
      // It would resolve against the project, which must not choose the program.
      throw new Error(
        `The "tgPath" setting must be an absolute path or start with ~/, not ${path}.`,
      );
    }
    if (!(await executable(path))) {
      throw new Error(`The "tgPath" setting points to ${path}, which isn't an executable file.`);
    }
    return { path, from: "setting" };
  }
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(directory, "tg");
    // A relative entry would run whatever the project calls `tg`.
    if (isAbsolute(directory) && (await executable(path)) && (await isCompatible(path))) {
      return { path, from: "PATH" };
    }
  }
  return { path: await install(options), from: "download" };
}

// Other programs are called `tg` too (a Telegram client, for one), and another tgk release may speak
// another protocol, so check before using it.
async function isCompatible(path: string): Promise<boolean> {
  let cache: string | undefined;
  try {
    const { stdout } = await run(path, ["serve", "--help"], { timeout: 5000 });
    if (!stdout.includes("JSONL") || !stdout.includes("--cache")) {
      return false;
    }
    cache = await mkdtemp(join(tmpdir(), "pi-tgk-check-"));
    // It introduces itself, then stops because its input is closed.
    const serving = run(path, ["serve", "--cache", cache], { timeout: 5000 });
    serving.child.stdin?.on("error", () => {}).end();
    const [hello = ""] = (await serving).stdout.split("\n");
    return speaksProtocol(JSON.parse(hello).protocol);
  } catch {
    return false;
  } finally {
    if (cache !== undefined) {
      await rm(cache, { recursive: true, force: true });
    }
  }
}

async function install(options: FindOptions): Promise<string> {
  const target = join(options.home, TGK_VERSION);
  const tg = join(target, "bin", "tg");
  await prune(options.home, 1, (name) => name.startsWith(".download-"));
  if (await executable(tg)) {
    await removeOld(options.home);
    return tg;
  }
  if (options.install === "never") {
    throw new Error(
      'No tg binary was found, and "install" is set to "never". Install tgk (https://tgk.dev) or set "tgPath".',
    );
  }
  const wanted = (options.packages ?? PACKAGES)[`${process.platform}-${process.arch}`];
  if (wanted === undefined) {
    throw new Error(
      `tgk has no prebuilt package for ${process.platform}-${process.arch}. ` +
        `Build tg from source (${SOURCE}) and set "tgPath".`,
    );
  }
  const problem = systemProblem();
  if (problem !== undefined && options.packages === undefined) {
    throw new Error(`${problem} Build tg from source (${SOURCE}) and set "tgPath".`);
  }
  await mkdir(options.home, { recursive: true });
  // Releases arrive here whole, so one without its binary is damaged, and would block the new one.
  await rm(target, { recursive: true, force: true });
  const work = await mkdtemp(join(options.home, ".download-"));
  try {
    const archive = join(work, wanted.archive);
    await download(
      `${options.releases ?? RELEASES}/v${TGK_VERSION}/${wanted.archive}`,
      archive,
      wanted.sha256,
      options,
    );
    options.onProgress?.("unpacking tgk…");
    const [command, args] = wanted.archive.endsWith(".zip")
      ? (["unzip", ["-q", archive, "-d", work]] as const)
      : (["tar", ["-xzf", archive, "-C", work]] as const);
    await run(command, [...args], { timeout: UNPACK_MS, signal: options.signal });
    try {
      await rename(join(work, wanted.name), target);
    } catch (error) {
      // Another pi session may have finished first.
      if (!(await executable(tg))) {
        throw error;
      }
    }
    if (!(await executable(tg))) {
      throw new Error(`${target} has no bin/tg. Delete that folder and try again.`);
    }
    await removeOld(options.home);
    return tg;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Deletes releases that no version of pi-tgk has used for a while. */
async function removeOld(home: string): Promise<void> {
  // Tells other versions of pi-tgk that this release is still in use.
  const now = new Date();
  await utimes(join(home, TGK_VERSION), now, now).catch(() => undefined);
  await prune(
    home,
    UNUSED_DAYS,
    (name) => name !== TGK_VERSION && /^\d+\.\d+\.\d+/.test(name) && isIdle(join(home, name)),
  );
}

/** Whether no process is running from `directory`. If that can't be told, assumes one is. */
async function isIdle(directory: string): Promise<boolean> {
  try {
    await run("pgrep", ["-f", `${directory}/`.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")]);
    return false;
  } catch (error) {
    // 1 means that nothing matched; anything else is a failure to look.
    return (error as { code?: unknown }).code === 1;
  }
}

async function download(
  url: string,
  file: string,
  sha256: string,
  options: Pick<FindOptions, "onProgress" | "signal">,
): Promise<void> {
  const { onProgress } = options;
  const stall = new AbortController();
  const signal =
    options.signal === undefined ? stall.signal : AbortSignal.any([stall.signal, options.signal]);
  const timer = setTimeout(() => stall.abort(), STALL_MS);
  try {
    onProgress?.("downloading tgk…");
    const response = await fetch(url, { signal });
    if (!response.ok || response.body === null) {
      throw new Error(`HTTP ${response.status}`);
    }
    const total = Number(response.headers.get("content-length")) || 0;
    const hash = createHash("sha256");
    let received = 0;
    let shown = -1;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        timer.refresh();
        hash.update(chunk);
        received += chunk.length;
        const percent = total > 0 ? Math.floor((received / total) * 100) : 0;
        if (percent !== shown) {
          shown = percent;
          onProgress?.(`downloading tgk… ${percent}% of ${Math.round(total / 1e6)} MB`);
        }
        done(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      meter,
      createWriteStream(file),
      {
        signal,
      },
    );
    if (hash.digest("hex") !== sha256) {
      throw new Error("the file's SHA-256 doesn't match the pinned release, so it was discarded");
    }
  } catch (error) {
    const why = options.signal?.aborted
      ? "it was cancelled"
      : stall.signal.aborted
        ? "the connection stalled"
        : reason(error);
    throw new Error(`Couldn't download ${url}: ${why}`);
  } finally {
    clearTimeout(timer);
  }
}

function reason(error: unknown): string {
  const { message, cause } = error as Error;
  return cause instanceof Error ? `${message} (${cause.message})` : message;
}

function systemProblem(): string | undefined {
  if (process.platform === "darwin" && Number.parseInt(release(), 10) < MIN_DARWIN) {
    return "The prebuilt tgk package needs macOS 15 or later.";
  }
  if (process.platform !== "linux") {
    return undefined;
  }
  const report = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined;
  if (report?.header === undefined) {
    return undefined;
  }
  const version = report.header.glibcVersionRuntime;
  if (version === undefined) {
    return `The prebuilt tgk package needs glibc ${MIN_GLIBC} or later, and this system doesn't use glibc.`;
  }
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const [needMajor = 0, needMinor = 0] = MIN_GLIBC.split(".").map(Number);
  const enough = major > needMajor || (major === needMajor && minor >= needMinor);
  return enough
    ? undefined
    : `The prebuilt tgk package needs glibc ${MIN_GLIBC} or later, and this system has ${version}.`;
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Deletes what `chosen` picks in `directory` if it hasn't been written for `days`, as far as it can. */
export async function prune(
  directory: string,
  days: number,
  chosen: (name: string, info: Stats) => boolean | Promise<boolean>,
): Promise<void> {
  for (const name of await readdir(directory).catch(() => [])) {
    const path = join(directory, name);
    const info = await stat(path).catch(() => undefined);
    if (
      info !== undefined &&
      Date.now() - info.mtimeMs > days * DAY_MS &&
      (await chosen(name, info))
    ) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// Reads ~/.pi/agent/tgk.json. Only the personal file is read: `tgPath` names a program to run,
// so a cloned repository must not be able to set it.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Config = {
  /** Path to your own `tg` binary. Empty: use a compatible `tg` on PATH, else download one. */
  tgPath: string;
  /** Whether to download tgk on first use when no `tg` is found. */
  install: "auto" | "never";
  graphics: "auto" | "on" | "off";
  /** How frames reach the terminal: shared memory (local only) or inline PNG. */
  transport: "auto" | "shm" | "png";
  /** How many browser-backed views may animate at once. */
  liveViews: number;
  /** Minutes before an untouched view freezes. Web pages and feeds stay live. */
  idleMinutes: number;
  /** Whether charts animate. */
  motion: boolean;
  /** Terminal background as #rrggbb, if detection gets it wrong. */
  background: string;
  /** Ask before showing a view. `remote` asks only for URLs that aren't on this machine. */
  confirm: "never" | "remote" | "always";
  /** Opens the latest view full screen. Empty disables it. */
  shortcut: string;
};

export const DEFAULTS: Config = {
  tgPath: "",
  install: "auto",
  graphics: "auto",
  transport: "auto",
  liveViews: 6,
  idleMinutes: 10,
  motion: true,
  background: "",
  confirm: "remote",
  shortcut: "ctrl+alt+g",
};

// Used when the file or one of these settings can't be read: a typo must not turn off a safeguard.
const STRICT = { install: "never", confirm: "always" } as const;

const CHOICES: { [K in keyof Config]?: readonly string[] } = {
  install: ["auto", "never"],
  graphics: ["auto", "on", "off"],
  transport: ["auto", "shm", "png"],
  confirm: ["never", "remote", "always"],
};

export function configPath(agentDir: string): string {
  return join(agentDir, "tgk.json");
}

export function loadConfig(agentDir: string): { config: Config; problems: string[] } {
  const file = configPath(agentDir);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return missing
      ? { config: { ...DEFAULTS }, problems: [] }
      : unreadable(`Couldn't read ${file}: ${String(error)}`);
  }
  try {
    return parseConfig(JSON.parse(text));
  } catch (error) {
    return unreadable(`${file} isn't valid JSON: ${(error as Error).message}`);
  }
}

function unreadable(problem: string): { config: Config; problems: string[] } {
  return {
    config: { ...DEFAULTS, ...STRICT },
    problems: [
      `${problem} (until it's fixed, pi-tgk asks before showing anything and doesn't download tgk)`,
    ],
  };
}

/** Keeps valid settings and reports the rest, so one typo doesn't disable the extension. */
export function parseConfig(raw: unknown): { config: Config; problems: string[] } {
  const config: Record<string, unknown> = { ...DEFAULTS };
  const problems: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return unreadable("tgk.json must contain a JSON object");
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key === "$schema") {
      continue;
    }
    if (!Object.hasOwn(DEFAULTS, key)) {
      problems.push(`Unknown setting "${key}"`);
      continue;
    }
    const name = key as keyof Config;
    const choices = CHOICES[name];
    if (name in STRICT && !choices?.includes(value as string)) {
      config[name] = STRICT[name as keyof typeof STRICT];
      problems.push(
        `"${key}" must be one of: ${choices?.join(", ")} (using "${String(config[name])}" until it's fixed)`,
      );
    } else if (typeof value !== typeof DEFAULTS[name]) {
      problems.push(`"${key}" must be a ${typeof DEFAULTS[name]}`);
    } else if (choices !== undefined && !choices.includes(value as string)) {
      problems.push(`"${key}" must be one of: ${choices.join(", ")}`);
    } else if (typeof value === "number" && !(Number.isFinite(value) && value > 0)) {
      problems.push(`"${key}" must be greater than 0`);
    } else if (name === "background" && value !== "" && !/^#[0-9a-f]{6}$/i.test(value as string)) {
      problems.push('"background" must look like #1e1e2e');
    } else {
      config[key] = value;
    }
  }
  config.liveViews = Math.max(1, Math.round(config.liveViews as number));
  return { config: config as Config, problems };
}

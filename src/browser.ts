// Opens a page in the user's own browser.

import { spawn } from "node:child_process";

/**
 * Opens a web address, or copies it if there is no browser to open here: over SSH, it would start on the
 * wrong machine. Resolves with what happened, in words for the user.
 */
export function browse(address: string, copy: (text: string) => void): Promise<string> {
  const { href, protocol } = new URL(address);
  if (protocol !== "http:" && protocol !== "https:") {
    // The page chooses its address, and other schemes can start other programs.
    throw new Error(`Not a web address: ${href}`);
  }
  const copied = () => {
    copy(href);
    return "Copied the address to open in your browser";
  };
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) {
    return Promise.resolve(copied());
  }
  return new Promise((resolve) => {
    const child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [href], {
      stdio: "ignore",
      detached: true,
    });
    child.once("error", () => resolve(copied()));
    child.once("spawn", () => resolve("Opened in your browser"));
    child.unref();
  });
}

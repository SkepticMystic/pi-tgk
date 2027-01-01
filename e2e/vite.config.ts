import { availableParallelism } from "node:os";
import { defineConfig } from "vite-plus";

// Every session runs a terminal and a browser without a GPU, which keeps about three cores busy.
const workers =
  Number(process.env.E2E_WORKERS) || Math.max(1, Math.floor(availableParallelism() / 3));

export default defineConfig({
  // The checkout is mounted read-only.
  cacheDir: "/tmp/vite",
  test: {
    root: import.meta.dirname,
    testTimeout: 90_000,
    hookTimeout: 30_000,
    maxWorkers: workers,
    projects: [
      { extends: true, test: { name: "e2e", include: ["*.e2e.ts"], exclude: ["alone.e2e.ts"] } },
      // These look at what the whole machine has left over, so nothing else may run.
      {
        extends: true,
        test: { name: "alone", include: ["alone.e2e.ts"], sequence: { groupOrder: 1 } },
      },
    ],
  },
});

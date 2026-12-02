import { defineConfig } from "vitest/config";
import { resolve } from "path";

/**
 * Explicitly invoked native rehearsal only.
 *
 * The scenario file is named `*.rehearsal.ts`, so the ordinary `vitest.config.ts` suite never
 * discovers or registers it: a normal run neither skips a test nor needs PostgreSQL/n8n/Docker.
 * This config is the only way to run it, and it requires the loopback rehearsal interface.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/server/workflows/__tests__/governed-reply.rehearsal.ts"],
    fileParallelism: false,
    testTimeout: 240_000,
    hookTimeout: 120_000,
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
});

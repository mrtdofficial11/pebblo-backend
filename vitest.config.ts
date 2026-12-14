import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    environment: "node",
    // Each test file builds its own app on a fresh in-memory database.
    pool: "forks",
    // Each worker runs its own embedded Postgres; one per core overloads busy machines without finishing sooner.
    maxWorkers: "50%",
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});

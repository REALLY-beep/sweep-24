import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["server/**/*.test.ts", "desktop/**/*.test.ts", "shared/**/*.test.ts"],
    environment: "node"
  }
});

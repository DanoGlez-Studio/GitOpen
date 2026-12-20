import { defineConfig } from "@playwright/test";
import { channel } from "./browser";

// `pnpm e2e`: whole journeys in the interface, against the real commands and repositories
// made for each test. They don't end in `.test.ts`, or Vitest would take them.
export default defineConfig({
  testDir: "tests",
  testMatch: "*.e2e.ts",
  outputDir: "results",
  globalSetup: "./setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // One that only passes at the second attempt has something to fix.
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    channel,
    actionTimeout: 15_000,
    locale: "en-US",
    colorScheme: "dark",
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure",
  },
});

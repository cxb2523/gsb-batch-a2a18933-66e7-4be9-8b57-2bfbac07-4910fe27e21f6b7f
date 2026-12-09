/**
 * Temporary e2e config for local verification: reuses the probe dev server on
 * :5179 instead of starting the config's own `npm run dev` (which would hit
 * Vite's project command-lock). The shipped playwright.config.ts is unchanged.
 */
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "../e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [["line"]],
  use: {
    baseURL: "http://localhost:5179",
    trace: "off",
    viewport: { width: 1280, height: 800 },
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});

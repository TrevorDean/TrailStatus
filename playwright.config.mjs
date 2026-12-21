// Layout tests in real browsers: ui-tests/ (see CLAUDE.md, "Verifying frontend
// changes"). Serves public/ statically; the tests supply the /api data.
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.UI_TEST_PORT || 8790);

export default defineConfig({
  testDir: "ui-tests",
  testMatch: "*.spec.mjs",
  fullyParallel: true,
  // One retry in CI; a test that passes only on retry is reported as "flaky".
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://localhost:${PORT}`, trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } }
  ],
  webServer: {
    command: "node ui-tests/server.mjs",
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: !process.env.CI
  }
});

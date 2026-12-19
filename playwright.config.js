// E2E tests. Without NATTRAEK_URL the static build in dist/ is served by Python (browser path only);
// with NATTRAEK_URL (e.g. a running `nattraek serve`) the tests run against that server.
import { defineConfig } from "@playwright/test";

const url = process.env.NATTRAEK_URL;
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  use: { baseURL: url || "http://127.0.0.1:8799", trace: "retain-on-failure" },
  webServer: url
    ? undefined
    : { command: "python3 -m http.server 8799 --bind 127.0.0.1 --directory dist", url: "http://127.0.0.1:8799/", reuseExistingServer: true },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});

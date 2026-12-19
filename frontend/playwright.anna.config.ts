import { defineConfig } from "@playwright/test";

/**
 * The Anna edition in a real browser. Its "server" lives in the page, so nothing runs here but a
 * static server for the build, with the platform's SDK replaced by a fake one (e2e-anna/sdk.ts)
 * that keeps the store in the page's localStorage. No Python, no model. In the edition's mode, the
 * server sends the platform's security policy with every page but frame.html (vite.config.ts), so
 * that what the platform would refuse fails here too.
 *
 * Every test has a browser context of its own, so a store of its own that starts empty: the
 * tests share nothing and run side by side.
 */
// E2E_ANNA_PORT lets two copies of the repository run their suites side by side.
const PORT = Number(process.env.E2E_ANNA_PORT ?? 3097);
export const ANNA = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "./e2e-anna",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  timeout: 60_000,
  expect: { timeout: 10_000 },

  use: {
    baseURL: ANNA,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },

  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
    // On Anna the page lives in a frame that has the phone's width. Here, with no viewport tag
    // (the shell sets it), a phone's emulation would lay the page out at 980 px: the frame's
    // width is given instead, with a touch screen.
    { name: "phone", use: { viewport: { width: 375, height: 812 }, isMobile: false, hasTouch: true } },
  ],

  webServer: {
    command: `npx vite preview --mode anna --outDir dist-anna-e2e --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `${ANNA}/seed.html`,
    timeout: 30_000,
  },
});

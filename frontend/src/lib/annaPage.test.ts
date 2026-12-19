import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "vite";
import { expect, test } from "vitest";
import { editionPlugins } from "../../vite.config";

/** What the browser edition's build leaves out of the page and the package: the platform's shell
 *  shows the app's icon, and its frame has no tab of its own. */

const named = (plugins: Plugin[], name: string) => plugins.find((plugin) => plugin.name === name);
const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

test("the browser edition's page links no icon, and the self-hosted one keeps both", () => {
  expect(page, "the page this is measured on").toMatch(/rel="icon"/);
  expect(page).toMatch(/rel="apple-touch-icon"/);

  const shell = named(editionPlugins(true), "evermind-without-shell-tags")!;
  const transform = shell.transformIndexHtml as (html: string) => string;
  const built = transform(page);
  expect(built).not.toMatch(/rel="icon"/);
  expect(built).not.toMatch(/rel="apple-touch-icon"/);
  // The first screen still draws the mark, from its sheet.
  expect(built).toMatch(/href="\/boot.css"/);
  expect(built).toMatch(/class="boot-mark" src="\/favicon.svg"/);

  expect(named(editionPlugins(false), "evermind-without-shell-tags"), "the self-hosted page keeps its tags").toBeUndefined();
});

test("the browser edition's package carries no icon file the first screen does not draw", () => {
  const plugin = named(editionPlugins(true), "evermind-without-icon-files")!;
  expect(plugin.apply).toBe("build");
  expect(named(editionPlugins(false), "evermind-without-icon-files")).toBeUndefined();

  const root = mkdtempSync(join(tmpdir(), "evermind-anna-"));
  (plugin.configResolved as (config: unknown) => void)({ root, build: { outDir: "out" } });
  mkdirSync(join(root, "out"));
  for (const name of ["apple-touch-icon.png", "favicon.svg", "boot.css"]) writeFileSync(join(root, "out", name), "x");
  (plugin.closeBundle as () => void)();
  expect(existsSync(join(root, "out", "apple-touch-icon.png"))).toBe(false);
  expect(existsSync(join(root, "out", "favicon.svg")), "the first screen's mark").toBe(true);
  expect(existsSync(join(root, "out", "boot.css")), "the first screen's sheet").toBe(true);
});

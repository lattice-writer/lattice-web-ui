// What the end-to-end files share: the host under test and the owner's steps in the workspace.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const require = createRequire(import.meta.url);
export const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
export const origin = process.env.LATTICE_E2E_ORIGIN || "https://127.0.0.1:18491";
export const project = process.env.LATTICE_E2E_PROJECT;
export const root = process.env.LATTICE_HOST_ROOT || join(homedir(), ".local/share/lattice-host");
const token = readFileSync(join(root, "access-token"), "utf8").trim();

export async function context(browser, options = {}) {
  return browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 }, ...options });
}

export async function signInAsOwner(page, next = "/") {
  await page.goto(`${origin}/__gateway/login?next=${encodeURIComponent(next)}`);
  // Owner sign-in sits in a disclosure, as on the v0.4.x landing page.
  if (!(await page.locator("details").evaluate((node) => node.open))) await page.locator("summary").click();
  await page.fill("#token", token);
  await page.click("button[type=submit]");
  await page.waitForURL(`${origin}${next}`);
}

/** The name in the title bar's project switcher. */
export async function activeProject(page) {
  return (await page.locator(".project-title > span").first().textContent()).trim();
}

/** Open a project from the tab that holds it, else from Lattice's own project
 *  menu, where the gateway lists the host's projects. `settle` waits for that
 *  list first; leave it out to switch at once. */
export async function openProject(page, at = origin, folder = project, { settle = true } = {}) {
  const name = basename(folder);
  if (new URL(page.url()).origin !== at) await page.goto(`${at}/`);
  await page.locator(".cm-content").first().waitFor({ timeout: 40_000 });
  if (settle) await page.waitForTimeout(2500);
  if ((await activeProject(page)) !== name) {
    // The click leaves the editor, so Lattice saves and builds, and it asks
    // before a switch in this tab that would stop the build.
    const stopBuild = page.getByRole("dialog", { name: /^Switch away from / })
      .getByRole("button", { name: "Switch project", exact: true });
    const tab = page.locator(`.project-tab[data-project-root$="/${name}"] .project-tab-name`);
    if (await tab.count()) {
      await tab.click();
    } else {
      await page.locator(".project-title").first().click();
      await page.getByRole("menu").getByText(name, { exact: true }).first().click();
    }
    const shown = page.locator(".project-title > span").first().getByText(name, { exact: true });
    await shown.or(stopBuild).first().waitFor({ timeout: 20_000 });
    if (await stopBuild.isVisible()) await stopBuild.click();
    await shown.waitFor({ timeout: 20_000 });
    await page.locator(".cm-content").first().waitFor({ timeout: 40_000 });
  }
  assert.equal(await activeProject(page), name);
  return name;
}

export async function waitForText(page, file, text) {
  for (let i = 0; i < 40; i++) {
    if (readFileSync(file, "utf8").includes(text)) return;
    await page.waitForTimeout(250);
  }
  assert.fail(`the edit never reached ${basename(file)}`);
}

/** Type a new comment line at the end of the open file and see it on disk. */
export async function editReachesDisk(page, folder = project) {
  const marker = `% edited through lattice-gateway ${Date.now()}`;
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(`\n${marker}`);
  await page.keyboard.press("Control+s");
  await waitForText(page, join(folder, "main.tex"), marker);
}

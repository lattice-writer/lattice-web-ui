// `lattice-host overleaf-login` on an installed headless host, with the
// workspace open in one tab throughout: it survives both restarts and, while
// Lattice has a window, still receives the project that Lattice hands over. No Overleaf account is used: the VNC
// session connects and hangs up.
//
//   LATTICE_E2E_KIT   the unpacked host kit
// and LATTICE_E2E_ORIGIN, LATTICE_E2E_PROJECT, LATTICE_E2E_SECOND and PLAYWRIGHT_CORE as in browser-host.e2e.mjs.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, before, test } from "node:test";

import { connectAndDisconnect } from "./vnc-connect.mjs";
import { activeProject, chromium, context, editReachesDisk, openProject, origin, project, signInAsOwner, waitForText } from "./workspace.mjs";

const kit = process.env.LATTICE_E2E_KIT;
const second = process.env.LATTICE_E2E_SECOND;
const port = 5999;

let browser, page, login;
before(async () => {
  browser = await chromium.launch();
  page = await (await context(browser)).newPage();
  await signInAsOwner(page);
  await openProject(page);
});
after(async () => {
  login?.child.kill("SIGTERM");
  await browser?.close();
});

const listening = () => execFileSync("ss", ["-ltnH", `sport = :${port}`], { encoding: "utf8" }).includes(`127.0.0.1:${port}`);
const running = (pattern) => {
  try {
    execFileSync("pgrep", ["-f", "--", pattern]);
    return true;
  } catch {
    return false;
  }
};

/** Mark the loaded page, so that the reload after a Lattice restart shows. */
const markPage = () => page.evaluate(() => { window.__e2eBeforeRestart = true; });

/** The same tab comes back by itself, on the project it showed, with nothing
 *  here choosing one for it. */
async function workspaceReturns(name) {
  await page.waitForFunction((wanted) => !window.__e2eBeforeRestart && !!document.querySelector(".cm-content")
    && document.querySelector(".project-title > span")?.textContent.trim() === wanted, name, { timeout: 90_000 });
  assert.equal(page.context().pages().length, 1);
}

/** Print the caret offset the tab holds for this folder's main.tex, so that a
 *  lost caret shows on which side of the restart it went. */
async function noteCaret(when, folder) {
  const stored = await page.evaluate((suffix) => {
    const projects = JSON.parse(localStorage.getItem("lattice.file-view-states.v1") || "{}");
    const root = Object.keys(projects).find((key) => key.endsWith(suffix));
    return projects[root]?.["main.tex"]?.text?.cursor;
  }, `/${basename(folder)}`);
  const end = readFileSync(join(folder, "main.tex"), "utf8").trimEnd().length;
  console.log(`caret ${when}: ${stored}; the text ends at ${end}`);
}

/** Only saved text is promised across a restart of Lattice, so this line is on
 *  disk before the restart; returns it. */
async function savedLine(folder) {
  await editReachesDisk(page, folder);
  // The caret outlives a restart only once it is on disk: the tab notes it
  // 250 ms after it moves, and the WebKit keeping the copy for the next start
  // writes it later still, unseen from here. Stopping the service kills that
  // WebKit too.
  await page.waitForTimeout(3000);
  await noteCaret("before the restart", folder);
  return readFileSync(join(folder, "main.tex"), "utf8").trimEnd().split("\n").at(-1);
}

/** The line is still there, the caret still at its end. */
async function caretAfter(folder, line) {
  await page.locator(".cm-content", { hasText: line }).first().waitFor({ timeout: 20_000 });
  await page.locator(".cm-content").first().focus();
  await page.keyboard.type(" kept");
  await waitForText(page, join(folder, "main.tex"), `${line} kept`);
}

/** Start the command and wait until it shares the display. Its output holds the
 *  one-time VNC password, so nothing here ever prints it. */
async function shareDisplay() {
  const child = spawn(join(kit, "lattice-host"), ["overleaf-login"], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exit = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  login = { child, exit };
  for (let i = 0; i < 90 && !listening(); i++) {
    assert.equal(child.exitCode, null, "overleaf-login ended before it shared the display");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(listening(), "the display is shared on the loopback address");
  assert.ok(!running("--browser-host --headless"), "Lattice has a window while the display is shared");
  return { ...login, password: () => output.match(/Password: ([0-9a-f]{8})/)?.[1] };
}

async function backToHeadless(exit) {
  assert.equal(await exit, 0);
  assert.ok(!listening(), "the display is no longer shared");
  assert.ok(running("--browser-host --headless --browser-public-origin"), "Lattice is headless again");
}

test("a VNC sign-in session ends at disconnect and the open tab works during and after it", { timeout: 300_000 }, async () => {
  const [first, other] = [project, second].map((folder) => basename(folder));
  await markPage();
  const sharing = await shareDisplay();
  await workspaceReturns(first);

  // A project this tab has not held comes over from Lattice's window, with a
  // line in the first one still unsaved.
  assert.equal(await page.locator(`.project-tab[data-project-root$="/${other}"]`).count(), 0);
  const unsaved = `% unsaved at the handover ${Date.now()}`;
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(`\n${unsaved}`);
  assert.ok(!readFileSync(join(project, "main.tex"), "utf8").includes(unsaved), "the line is not saved yet");
  await openProject(page, origin, second, { settle: false });
  assert.equal(page.context().pages().length, 1);
  await openProject(page, origin, project, { settle: false });
  await caretAfter(project, unsaved);
  await openProject(page, origin, second, { settle: false });
  assert.equal(await activeProject(page), other);

  const line = await savedLine(second);
  await markPage();
  await connectAndDisconnect(port, sharing.password());
  await backToHeadless(sharing.exit);
  await workspaceReturns(other);
  await noteCaret("after the restart", second);
  await caretAfter(second, line);
});

test("a dropped SSH session still goes back to headless", { timeout: 300_000 }, async () => {
  const shown = await activeProject(page);
  const folder = shown === basename(project) ? project : second;
  await markPage();
  const sharing = await shareDisplay();
  await workspaceReturns(shown);
  const line = await savedLine(folder);
  await markPage();
  sharing.child.kill("SIGHUP");
  await backToHeadless(sharing.exit);
  await workspaceReturns(shown);
  await noteCaret("after the restart", folder);
  await caretAfter(folder, line);
});

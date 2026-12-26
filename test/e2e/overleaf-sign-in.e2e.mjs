// `lattice-host overleaf-login` on an installed headless host, with the
// workspace open in one tab throughout. No Overleaf account is used: the VNC
// session connects and hangs up.
//
//   LATTICE_E2E_KIT   the unpacked host kit
// and LATTICE_E2E_ORIGIN, LATTICE_E2E_PROJECT and PLAYWRIGHT_CORE as in browser-host.e2e.mjs.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { connectAndDisconnect } from "./vnc-connect.mjs";
import { chromium, context, editReachesDisk, openProject, signInAsOwner } from "./workspace.mjs";

const kit = process.env.LATTICE_E2E_KIT;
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

/** The same tab comes back by itself and edits the project again. */
async function workspaceReturns() {
  await page.waitForFunction(() => !window.__e2eBeforeRestart && !!document.querySelector(".cm-content"), null, { timeout: 90_000 });
  await openProject(page);
  await editReachesDisk(page);
  assert.equal(page.context().pages().length, 1);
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
  await markPage();
  const sharing = await shareDisplay();
  await workspaceReturns();
  await markPage();
  await connectAndDisconnect(port, sharing.password());
  await backToHeadless(sharing.exit);
  await workspaceReturns();
});

test("a dropped SSH session still goes back to headless", { timeout: 300_000 }, async () => {
  await markPage();
  const sharing = await shareDisplay();
  await workspaceReturns();
  await markPage();
  sharing.child.kill("SIGHUP");
  await backToHeadless(sharing.exit);
  await workspaceReturns();
});

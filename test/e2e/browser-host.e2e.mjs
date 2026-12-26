// End-to-end check of an installed host kit with real Lattice behind lattice-gateway.
//
//   LATTICE_E2E_ORIGIN         a gateway reached from outside the tailnet (sign-in and pairing),
//                              e.g. a second gateway on the same Lattice behind test/e2e/tls-front.mjs
//   LATTICE_E2E_TAILNET_ORIGIN the Tailscale Serve/Funnel origin, reached from the owner's tailnet login
//   LATTICE_E2E_AGENT_ORIGIN   the Agent origin that goes with LATTICE_E2E_TAILNET_ORIGIN, else LATTICE_E2E_ORIGIN
//   LATTICE_E2E_AGENT_TURN     set to also run one Agent turn
//   LATTICE_E2E_UNSANDBOXED    set on a host without bubblewrap: the Agent panel must say it runs without it
//   LATTICE_E2E_SECOND         a second project folder in the host's projects folder (project switching)
//   LATTICE_E2E_PROJECT        a scratch project folder in the host's projects folder (edited by the test)
//   PLAYWRIGHT_CORE            path to playwright-core
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const origin = process.env.LATTICE_E2E_ORIGIN || "https://127.0.0.1:18491";
const project = process.env.LATTICE_E2E_PROJECT;
const tailnet = process.env.LATTICE_E2E_TAILNET_ORIGIN;
const root = process.env.LATTICE_HOST_ROOT || join(homedir(), ".local/share/lattice-host");
const token = readFileSync(join(root, "access-token"), "utf8").trim();
const shots = process.env.LATTICE_E2E_SHOTS;

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function context(options = {}) {
  return browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 }, ...options });
}

async function signInAsOwner(page, next = "/") {
  await page.goto(`${origin}/__gateway/login?next=${encodeURIComponent(next)}`);
  // Owner sign-in sits in a disclosure, as on the v0.4.x landing page.
  if (!(await page.locator("details").evaluate((node) => node.open))) await page.locator("summary").click();
  await page.fill("#token", token);
  await page.click("button[type=submit]");
  await page.waitForURL(`${origin}${next}`);
}

/** Open a project from Lattice's own project menu: the gateway lists the
 *  host's projects there. The tab stays the same one. */
async function openProject(page, at = origin, folder = project) {
  const name = folder.split("/").filter(Boolean).at(-1);
  if (new URL(page.url()).origin !== at) await page.goto(`${at}/`);
  await page.locator(".cm-content").first().waitFor({ timeout: 40_000 });
  await page.waitForTimeout(2500); // the gateway adds the projects to Lattice's recent list
  const title = () => page.evaluate(() => document.body.innerText.split("\n")[0].trim());
  if ((await title()) !== name) {
    await page.locator("button", { hasText: await title() }).first().click();
    await page.getByText(name, { exact: true }).first().click();
    for (let i = 0; i < 80 && (await title()) !== name; i++) await page.waitForTimeout(250);
    await page.locator(".cm-content").first().waitFor({ timeout: 40_000 });
  }
  assert.equal(await title(), name);
  return name;
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
}

test("a stranger only ever sees the sign-in page", async () => {
  const ctx = await context();
  const page = await ctx.newPage();
  await page.goto(`${origin}/`);
  assert.equal(new URL(page.url()).pathname, "/__gateway/login");
  const api = await ctx.request.get(`${origin}/__lattice_session`);
  assert.equal(api.status(), 401);
  await ctx.close();
});

test("the owner opens a project, edits it, and the edit reaches the disk", { skip: !project && "set LATTICE_E2E_PROJECT" }, async () => {
  const ctx = await context();
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signInAsOwner(page);
  const name = await openProject(page);
  await page.getByText(name, { exact: true }).first().waitFor();
  const marker = `% edited through lattice-gateway ${Date.now()}`;
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(`\n${marker}`);
  await page.keyboard.press("Control+s");
  await assert.doesNotReject(async () => {
    for (let i = 0; i < 40; i++) {
      if (readFileSync(join(project, "main.tex"), "utf8").includes(marker)) return;
      await page.waitForTimeout(250);
    }
    throw new Error("the edit never reached main.tex");
  });
  await shot(page, "e2e-owner-edit");
  assert.deepEqual(errors, []);
  await ctx.close();
});

// LAWU-6: on a headless Lattice a project opens in the same tab, with no reload.
const second = process.env.LATTICE_E2E_SECOND;
test("switching projects keeps the tab, with no reload, and keeps an unsaved line", { skip: (!project || !second) && "set LATTICE_E2E_PROJECT and LATTICE_E2E_SECOND" }, async () => {
  const ctx = await context();
  const page = await ctx.newPage();
  await signInAsOwner(page);
  await openProject(page);
  await page.evaluate(() => { window.__e2eSameTab = true; });
  const marker = `% typed and not saved ${Date.now()}`;
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(`\n${marker}`);
  await openProject(page, origin, second);
  await openProject(page);
  await page.locator(".cm-content", { hasText: marker }).first().waitFor({ timeout: 20_000 });
  assert.equal(await page.evaluate(() => window.__e2eSameTab), true, "the page never reloaded");
  assert.equal(ctx.pages().length, 1, "no second tab opened");
  await shot(page, "e2e-project-switch");
  await ctx.close();
});

// LAWU-6: the page is served unrewritten, so the PDF must still arrive through the gateway.
test("a build draws the PDF", { skip: !project && "set LATTICE_E2E_PROJECT" }, async () => {
  const ctx = await context();
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signInAsOwner(page);
  await openProject(page);
  // Lattice's own Linux check uses these: headers also hold an inert copy of the button.
  await page.locator("button.trellis-build-button:not(.trellis-tools-reserve *)").first().click();
  await page.locator('.pdfViewer .page[data-page-number="1"] canvas').first().waitFor({ timeout: 120_000 });
  await shot(page, "e2e-pdf");
  assert.deepEqual(errors, []);
  await ctx.close();
});

// LAWU-6: a headless Lattice opens links in a new tab; Phone and app stays in this one.
test("the plugin's Phone and app address opens as a dialog in this tab", async () => {
  const ctx = await context();
  const page = await ctx.newPage();
  await signInAsOwner(page);
  await page.locator(".cm-content, .welcome-screen").first().waitFor({ timeout: 60_000 });
  await page.waitForTimeout(2500);
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:opener|open_url", { url: `${location.origin}/__gateway/devices` }));
  await page.locator("[data-lattice-gateway=phone] .ui-settings-group").first().waitFor({ timeout: 30_000 });
  assert.equal(ctx.pages().length, 1);
  await ctx.close();
});

test("a paired phone reaches Lattice, and revoking it cuts it off", async () => {
  const owner = await context();
  const ownerPage = await owner.newPage();
  // The devices address opens Phone and app, a dialog in the workspace.
  await signInAsOwner(ownerPage);
  await ownerPage.goto(`${origin}/__gateway/devices`);
  const dialog = ownerPage.locator("[data-lattice-gateway=phone]");
  await dialog.locator(".ui-settings-group").first().waitFor({ timeout: 60_000 });
  assert.equal(await dialog.locator(".ui-settings-section-header-title").textContent(), "Phone and app");
  const created = ownerPage.waitForResponse((response) => response.url().endsWith("/__gateway/api/invites"));
  await dialog.getByRole("button", { name: "Pair a device" }).click();
  const { url: link } = await (await created).json();
  await dialog.locator(".phone-pair img").waitFor();
  // The message names no value: a failure must not print the one-time pairing link.
  assert.ok(new RegExp(`^${origin.replace(/[.]/g, "\\.")}/__gateway/pair#[0-9a-f]{48}$`).test(link),
    "the invite is a pairing link on the workspace origin");
  await shot(ownerPage, "e2e-phone-dialog");

  const phone = await context({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const phonePage = await phone.newPage();
  const bridgeOpened = phonePage.waitForEvent("websocket", {
    predicate: (socket) => socket.url().includes("/__lattice_bridge"), timeout: 40_000,
  });
  await phonePage.goto(link);
  const label = `E2E phone ${Date.now() % 1_000_000}`;
  await phonePage.fill("#label", label);
  await phonePage.getByRole("button", { name: "Connect this device" }).click();
  await phonePage.waitForURL(`${origin}/`);
  const bridge = await bridgeOpened;
  assert.ok(/^wss:\/\/[^/]+\/__lattice_bridge\?/.test(bridge.url()), "the phone reached Lattice's bridge through the gateway");
  await phonePage.waitForFunction(() => window.__LATTICE_BROWSER_RUNTIME__ === true, null, { timeout: 30_000 });
  await shot(phonePage, "e2e-phone");

  const closed = new Promise((resolve) => bridge.on("close", resolve));
  await ownerPage.goto(`${origin}/__gateway/devices`);
  const row = ownerPage.locator("[data-lattice-gateway=phone] .ui-settings-row", { hasText: label });
  await row.getByRole("button", { name: "Revoke" }).click();
  await closed;
  const after = await phone.request.get(`${origin}/__lattice_session`);
  assert.equal(after.status(), 401);
  await owner.close();
  await phone.close();
});

test("the owner finds Phone and app in Lattice's Settings", async () => {
  const ctx = await context();
  const page = await ctx.newPage();
  await signInAsOwner(page);
  await page.locator(".cm-content, .welcome-screen").first().waitFor({ timeout: 60_000 });
  await page.keyboard.press("Control+Comma");
  const item = page.locator(".settings-modal .settings-nav [data-lattice-gateway=settings-item]");
  await item.waitFor({ timeout: 60_000 });
  assert.equal((await item.textContent()).trim(), "Phone and app");
  assert.equal(await page.locator(".settings-nav > :last-child").getAttribute("data-lattice-gateway"), "settings-group", "after Lattice's own groups");
  await shot(page, "e2e-settings-entry");
  await item.click();
  // Opened from Settings, the page takes Settings' own content pane (the gateway's mount),
  // not the dialog that opens from elsewhere. Lattice's own groups stay in the modal, hidden
  // while the page is open, so the wait names the page element itself.
  await page.locator('.settings-modal[data-gateway-page="phone"] [data-gateway-page="phone"] .ui-settings-group').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(800); // the page's rise
  await shot(page, "e2e-settings-phone");
  await ctx.close();
});

test("two devices share the workspace: the one used last has it", { skip: !project && "set LATTICE_E2E_PROJECT" }, async () => {
  const notice = "#lattice-browser-runtime-error";
  const mac = await context();
  const macPage = await mac.newPage();
  await signInAsOwner(macPage);
  await macPage.locator(".cm-content").first().waitFor({ timeout: 40_000 });

  const phone = await context({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const phonePage = await phone.newPage();
  await signInAsOwner(phonePage);
  await phonePage.locator(".cm-content").first().waitFor({ timeout: 40_000 });

  // The Mac's tab lost the workspace, but still shows it, with no notice.
  await macPage.locator(notice).waitFor({ state: "attached", timeout: 20_000 });
  assert.equal(await macPage.locator(`${notice} p`).evaluate((node) => getComputedStyle(node).visibility), "hidden");
  assert.equal(await macPage.locator(notice).evaluate((node) => getComputedStyle(node).backgroundColor), "rgba(0, 0, 0, 0)");
  await macPage.waitForTimeout(3000);
  assert.equal(await phonePage.locator(notice).count(), 0, "an unused tab does not take the workspace back by itself");

  // Using the Mac's tab takes it back; the phone's tab is now the one left behind.
  await macPage.mouse.click(700, 450);
  await macPage.waitForLoadState("load");
  await macPage.locator(".cm-content").first().waitFor({ timeout: 40_000 });
  await phonePage.locator(notice).waitFor({ state: "attached", timeout: 20_000 });
  assert.equal(await macPage.locator(notice).count(), 0);
  await shot(phonePage, "e2e-replaced-phone");
  await mac.close();
  await phone.close();
});

test("another device opens the workspace used last, not the first one", { skip: !project && "set LATTICE_E2E_PROJECT" }, async () => {
  const mac = await context();
  const macPage = await mac.newPage();
  await signInAsOwner(macPage);
  const name = await openProject(macPage);
  // A device with no session of its own: it lands where the Mac was.
  const phone = await context({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const phonePage = await phone.newPage();
  await signInAsOwner(phonePage);
  await phonePage.locator(".cm-content").first().waitFor({ timeout: 40_000 });
  await phonePage.waitForTimeout(1500);
  const title = await phonePage.evaluate(() => document.body.innerText.split("\n")[0].trim());
  assert.equal(title, name);
  await mac.close();
  await phone.close();
});

test("the Agent loads from its own origin through the gateway", { skip: (!process.env.LATTICE_E2E_AGENT_ORIGIN || !project) && "set LATTICE_E2E_AGENT_ORIGIN and LATTICE_E2E_PROJECT" }, async () => {
  const agentOrigin = process.env.LATTICE_E2E_AGENT_ORIGIN;
  const ctx = await context();
  const page = await ctx.newPage();
  // On the tailnet the owner needs no sign-in. The Agent refuses projects in hidden folders.
  if (!tailnet) await signInAsOwner(page);
  await openProject(page, tailnet || origin);
  // The panel may already be open in this project's layout; Control+Alt+3 would then close it.
  if (!(await page.locator(".synara-frame-shell").count())) await page.keyboard.press("Control+Alt+3");
  await page.locator(".synara-frame-shell[data-ready]").first().waitFor({ timeout: 90_000 });
  // LAWU-6: bubblewrap is optional. Without it the Agent runs, and says it is not sandboxed.
  if (process.env.LATTICE_E2E_UNSANDBOXED) await page.locator(".agent-guard-notice").first().waitFor({ timeout: 10_000 });
  const frame = page.frameLocator(`iframe[src^="${agentOrigin}/"]`);
  await frame.getByRole("textbox").first().waitFor({ timeout: 40_000 });
  if (process.env.LATTICE_E2E_AGENT_TURN) {
    // Runs one turn with the host's signed-in agent CLI. The project's thread
    // keeps earlier turns, so look for an answer after the newest prompt.
    const prompt = `Reply with exactly the word GATEWAY-OK and nothing else. Do not read or edit any files. (${Date.now()})`;
    await frame.getByRole("textbox").first().fill(prompt);
    await page.keyboard.press("Enter");
    await assert.doesNotReject(async () => {
      for (let i = 0; i < 90; i++) {
        const lines = (await frame.locator("body").innerText()).split("\n").map((line) => line.trim());
        const asked = lines.lastIndexOf(prompt);
        if (asked >= 0 && lines.slice(asked + 1).includes("GATEWAY-OK")) return;
        await page.waitForTimeout(2000);
      }
      throw new Error("the Agent did not answer within three minutes");
    });
  }
  await shot(page, "e2e-agent");
  await ctx.close();
});

test("TeX installs are for the owner only", async () => {
  const stranger = await context();
  assert.equal((await stranger.request.post(`${origin}/__gateway/api/tex-install`, { data: { name: "lipsum" }, headers: { Origin: origin } })).status(), 401);
  await stranger.close();
  const ctx = await context();
  const page = await ctx.newPage();
  await signInAsOwner(page);
  const bad = await ctx.request.post(`${origin}/__gateway/api/tex-install`, { data: { name: "a;rm -rf" }, headers: { Origin: origin } });
  assert.ok([400, 404].includes(bad.status()), "a malformed package name is refused before tlmgr runs");
  await ctx.close();
});

test("on a phone, Lattice gets one panel with every view as a tab", { skip: !project && "set LATTICE_E2E_PROJECT" }, async () => {
  const phone = await context({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await phone.newPage();
  await signInAsOwner(page);
  await openProject(page);
  // The layout switch reloads the page once.
  await page.waitForTimeout(12_000);
  await page.locator(".cm-content").first().waitFor({ timeout: 30_000 });
  const width = await page.locator(".cm-content").first().evaluate((node) => node.getBoundingClientRect().width);
  assert.ok(width > 250, `the editor fills the phone (${Math.round(width)} px)`);
  await shot(page, "e2e-phone-layout");
  await phone.close();
  // The desktop gets its own layout back.
  const desk = await context();
  const deskPage = await desk.newPage();
  await signInAsOwner(deskPage);
  await openProject(deskPage);
  await deskPage.waitForTimeout(12_000);
  const panels = await deskPage.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("lattice.trellis-layout.v1:"));
    return key ? JSON.parse(localStorage.getItem(key)).document.root.kind : "none";
  });
  assert.notEqual(panels, "panel", "the wide layout is restored on a wide screen");
  await desk.close();
});

test("on the tailnet the owner gets Lattice with no sign-in and no extra controls", { skip: !tailnet && "set LATTICE_E2E_TAILNET_ORIGIN" }, async () => {
  const ctx = await context();
  const page = await ctx.newPage();
  await page.goto(`${tailnet}/`);
  assert.equal(new URL(page.url()).pathname, "/");
  await page.locator(".cm-content").first().waitFor({ timeout: 40_000 });
  // Only its name and icon (links, a style); no control of its own.
  assert.equal(await page.locator("body [data-lattice-gateway]:not(link, meta, style)").count(), 0, "the gateway adds nothing to Lattice's page");
  await shot(page, "e2e-tailnet");
  await ctx.close();
});

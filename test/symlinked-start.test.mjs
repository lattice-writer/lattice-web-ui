import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Intent: each automation script does its work, rather than exiting 0 in silence, when the
// path it is started by goes through a symlink, as macOS's temporary folder does.
function startThroughSymlink(t, script, ...args) {
  const directory = mkdtempSync(join(tmpdir(), "lattice-symlinked-start-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const checkout = join(directory, "checkout");
  symlinkSync(fileURLToPath(new URL("..", import.meta.url)), checkout);
  const manifest = join(directory, "lattice-plugin.toml");
  writeFileSync(manifest, 'schema = 1\nversion = "1.2.3"\n');
  // An empty environment keeps the workflow scripts from reaching GitHub.
  return spawnSync(process.execPath, [join(checkout, "automation", script), ...args.map((arg) => arg === "MANIFEST" ? manifest : arg)], { env: {}, encoding: "utf8" });
}

test("release-package.mjs prints the version when started through a symlink", (t) => {
  const result = startThroughSymlink(t, "release-package.mjs", "version", "MANIFEST");
  assert.equal(result.stdout, "1.2.3\n");
  assert.equal(result.status, 0);
});

for (const script of ["pr-ci.mjs", "pr-review.mjs", "agent-issue.mjs"]) {
  test(`${script} runs when started through a symlink`, (t) => {
    // With nothing to work on, a script that runs says so and fails.
    const result = startThroughSymlink(t, script);
    assert.equal(result.status, 1);
    assert.notEqual(result.stderr, "");
  });
}

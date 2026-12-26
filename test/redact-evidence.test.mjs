// Intent: credentials stay out of logs and release artifacts (AGENTS.md). The
// host end-to-end run uploads its logs publicly after this script.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("named tokens and keys in a log are redacted, and the rest of the line stays", () => {
  const dir = mkdtempSync(join(tmpdir(), "redact-"));
  try {
    const log = join(dir, "server.log");
    writeFileSync(log, [
      "ws connected /ws?token=Qm9keS1vZi1hLXRva2Vu.x_1 from loopback",
      'env {"OPENAI_API_KEY":"sk-stand-in","model":"stand-in"}',
      "Authorization: Bearer abcdefgh12345678",
      "thread 6513727481 finished, input_tokens: 1",
    ].join("\n"));
    execFileSync(process.execPath, [join(import.meta.dirname, "e2e/redact-evidence.mjs"), dir], {
      env: { ...process.env, LATTICE_HOST_ROOT: dir },
    });
    assert.equal(readFileSync(log, "utf8"), [
      "ws connected /ws?token=[redacted] from loopback",
      'env {"OPENAI_API_KEY":"[redacted]","model":"stand-in"}',
      "Authorization: Bearer [redacted]",
      "thread 6513727481 finished, input_tokens: 1",
    ].join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

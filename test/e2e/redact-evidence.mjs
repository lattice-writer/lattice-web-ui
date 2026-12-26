// Redacts the owner's access token, pairing links and named tokens or keys from
// the text evidence of a host end-to-end run: journals and logs under the given folder.
//
//   node test/e2e/redact-evidence.mjs <evidence-dir>
//
// The token is read from the host's access-token file, so it never reaches a
// command line. Pairing links are a 48-hex fragment after /__gateway/pair#.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("Usage: node test/e2e/redact-evidence.mjs <evidence-dir>");
const root = process.env.LATTICE_HOST_ROOT || join(homedir(), ".local/share/lattice-host");
// A run that failed before the token was written has no token to redact.
const tokenPath = join(root, "access-token");
const token = existsSync(tokenPath) ? readFileSync(tokenPath, "utf8").trim() : "";
if (token && token.length < 8) throw new Error("The access token is too short to redact safely.");

const pairingLink = /(\/__gateway\/pair#)[0-9a-f]{48}/g;
const hexSecret = /\b[0-9a-f]{48}\b/g;
// The Agent service's logs can quote its per-launch token or a provider key.
const namedSecret = /((?:token|api[_-]?key|authorization)["']?\s*[=:]\s*["']?(?:Bearer\s+)?|Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*|\bsk-[A-Za-z0-9_-]{6,}/gi;

function* textFiles(folder) {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) yield* textFiles(path);
    else if (/\.(log|txt|json)$/.test(name)) yield path;
  }
}

let redacted = 0;
for (const path of textFiles(dir)) {
  const before = readFileSync(path, "utf8");
  const withoutToken = token ? before.split(token).join("[redacted-token]") : before;
  const after = withoutToken
    .replace(pairingLink, "$1[redacted]")
    .replace(hexSecret, "[redacted]")
    .replace(namedSecret, (_, label) => `${label ?? ""}[redacted]`);
  if (after !== before) {
    writeFileSync(path, after);
    redacted += 1;
  }
}
console.log(`Redacted ${redacted} evidence file(s).`);

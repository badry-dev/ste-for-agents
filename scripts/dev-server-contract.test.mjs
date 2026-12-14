/**
 * Dev/preview server bind contract (AGENTS.md §0 and §1 "Where you are").
 *
 * The App Builder preview proxy only discovers a dev server on 0.0.0.0:8080.
 * PR #2 (CVE-2026-140097) flipped that bind three times in one PR
 * (0.0.0.0 -> localhost -> 127.0.0.1 -> 0.0.0.0) across vite.config.ts and the
 * `dev` script. The CVE fix is the Vite version floor, not the bind address,
 * so this test pins both: the bind contract and the patched Vite version.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

const DEV_HOST = "0.0.0.0";
const DEV_PORT = 8080;
const PREVIEW_HOST = "127.0.0.1";
const PREVIEW_PORT = 8081;
/** First Vite release with the CVE-2026-140097 dev-server RCE fix. */
const VITE_MIN_PATCHED = "8.3.8";

const FIX_HINT =
  "AGENTS.md requires the dev server on 0.0.0.0:8080 for the live preview. " +
  "To harden Vite, bump the vite version instead of changing the bind (see PR #2).";

/** Returns the body of the top-level `key: { ... }` object literal in vite.config.ts. */
/** Drops block comments and whole-line `//` comments so commented-out props never match. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function configBlock(source, key) {
  const match = new RegExp(`\\n\\s*${key}:\\s*\\{([^}]*)\\}`).exec(stripComments(source));
  assert.ok(match, `vite.config.ts has no \`${key}: { ... }\` block`);
  return match[1];
}

function blockValue(block, prop) {
  const match = new RegExp(`\\b${prop}:\\s*("([^"]*)"|'([^']*)'|[\\w.]+)`).exec(block);
  if (!match) return undefined;
  return match[2] ?? match[3] ?? match[1];
}

/** Values of `--flag value` / `--flag=value` in a CLI string. */
function cliFlag(command, flag) {
  const match = new RegExp(`--${flag}(?:=|\\s+)(\\S+)`).exec(command);
  return match ? match[1] : undefined;
}

/** Semver precedence for X.Y.Z[-pre][+build]; a prerelease sorts below its release. */
function compareSemver(a, b) {
  const parse = (v) => {
    const [core, pre = ""] = v.split("+")[0].split(/-(.*)/s);
    return { nums: core.split(".").map(Number), pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

/**
 * Lowest version a simple npm range admits, or null for forms this check does
 * not model (`||`, hyphen ranges, wildcards, upper bounds, tags).
 */
function rangeFloor(range) {
  const match = /^(\^|~|>=|=)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(String(range).trim());
  return match ? match[2] : null;
}

test("vite.config.ts dev server binds 0.0.0.0:8080 with strictPort", () => {
  const server = configBlock(read("vite.config.ts"), "server");
  assert.equal(blockValue(server, "host"), DEV_HOST, `vite.config.ts server.host: ${FIX_HINT}`);
  assert.equal(
    blockValue(server, "port"),
    String(DEV_PORT),
    `vite.config.ts server.port: ${FIX_HINT}`,
  );
  assert.equal(
    blockValue(server, "strictPort"),
    "true",
    "vite.config.ts server.strictPort must stay true",
  );
});

test("npm run dev does not override the bind with another host or port", () => {
  const dev = JSON.parse(read("package.json")).scripts.dev;
  assert.match(
    dev,
    /with-app-env\.mjs vite dev/,
    "`dev` must run Vite through scripts/with-app-env.mjs",
  );
  const host = cliFlag(dev, "host");
  const port = cliFlag(dev, "port");
  if (host !== undefined)
    assert.equal(host, DEV_HOST, `package.json scripts.dev --host: ${FIX_HINT}`);
  if (port !== undefined)
    assert.equal(port, String(DEV_PORT), `package.json scripts.dev --port: ${FIX_HINT}`);
});

test("vite preview stays loopback-only on 8081 and matches scripts/preview.mjs", () => {
  const preview = configBlock(read("vite.config.ts"), "preview");
  assert.equal(
    blockValue(preview, "host"),
    PREVIEW_HOST,
    "vite.config.ts preview.host must be 127.0.0.1",
  );
  assert.equal(
    blockValue(preview, "port"),
    String(PREVIEW_PORT),
    "vite.config.ts preview.port must be 8081",
  );
  const owner = /const PREVIEW_PORT = (\d+);/.exec(read("scripts/preview.mjs"));
  assert.ok(owner, "scripts/preview.mjs must declare `const PREVIEW_PORT = <port>;`");
  assert.equal(
    Number(owner[1]),
    PREVIEW_PORT,
    "scripts/preview.mjs PREVIEW_PORT drifted from vite.config.ts preview.port",
  );
});

test("startup.sh probes the dev server port and starts it with npm run dev", () => {
  const startup = read("startup.sh");
  assert.match(
    startup,
    new RegExp(`http://127\\.0\\.0\\.1:${DEV_PORT}/`),
    "startup.sh must probe http://127.0.0.1:8080/",
  );
  assert.match(
    startup,
    /npm run dev/,
    "startup.sh must start the app with `npm run dev` (AGENTS.md §1 rule 6)",
  );
});

test(`locked Vite is at least ${VITE_MIN_PATCHED} (CVE-2026-140097)`, () => {
  const lock = JSON.parse(read("package-lock.json"));
  const locked = lock.packages?.["node_modules/vite"]?.version;
  assert.ok(locked, "package-lock.json has no node_modules/vite entry");
  assert.ok(
    compareSemver(locked, VITE_MIN_PATCHED) >= 0,
    `package-lock.json resolves vite ${locked}; CVE-2026-140097 needs >= ${VITE_MIN_PATCHED}. Run \`npm install vite@^${VITE_MIN_PATCHED}\`.`,
  );
  const range = JSON.parse(read("package.json")).dependencies.vite;
  const floor = rangeFloor(range);
  assert.ok(
    floor,
    `package.json vite range "${range}" is not a single ^/~/>=/exact version; use "^${VITE_MIN_PATCHED}".`,
  );
  assert.ok(
    compareSemver(floor, VITE_MIN_PATCHED) >= 0,
    `package.json vite range "${range}" allows versions below ${VITE_MIN_PATCHED}; use "^${VITE_MIN_PATCHED}".`,
  );
});

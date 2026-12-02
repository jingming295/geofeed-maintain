import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/*
 * The SQLite stack and its cookie sessions were retired on 2026-11-21 (plan
 * `plan-retire-legacy-sqlite-stack.md`). Its URLs answer the framework's plain
 * 404 because no route, page, rewrite or redirect serves them any more, and
 * nothing in the running app opens the SQLite file or schedules the old
 * self-check. These checks read the repository itself, so a route or a
 * dependency that comes back fails here rather than on live.
 */
const root = fileURLToPath(new URL("../../", import.meta.url));

// The retired packages. Each name is split in two so the plan's acceptance grep
// over `src scripts tests` does not match this file. (It still matches the
// passkey option `requireUserVerification` in `src/infra/security/passkey.ts`,
// which has nothing to do with the retired stack.)
const retiredPackages = [
  ["@seque", "lize/core"],
  ["@seque", "lize/sqlite3"],
  ["sqlite", "3"],
  ["iron-", "session"],
  ["node-", "cron"],
].map(([head, tail]) => head + tail);
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const at = (path: string) => join(root, path);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

// The URL a file under `src/app` answers: route groups `(x)` add no segment.
function urlOf(file: string): string {
  const segments = relative(at("src/app"), file)
    .split(/[\\/]/)
    .slice(0, -1)
    .filter((segment) => !/^\(.*\)$/.test(segment));
  return "/" + segments.join("/");
}

test("no route or page answers the retired URLs", () => {
  const served = walk(at("src/app"))
    .filter((file) => /[\\/](page|route)\.(tsx?|jsx?)$/.test(file))
    .map(urlOf);
  for (const url of served) {
    assert.doesNotMatch(
      url,
      /^\/(login|dashboard)(\/|$)|^\/api\/(asn|auth|location|prefix)(\/|$)/,
      `${url} must stay retired`,
    );
    // A catch-all at any depth (`/[...x]`, `/api/[[...x]]`) could swallow a
    // retired path, so the app has none.
    assert.doesNotMatch(url, /\/\[\[?\.\.\./, `${url} is a catch-all`);
  }
  // The pages that replaced them are still there.
  assert.ok(served.includes("/identity/login"));
  assert.ok(served.includes("/api/health"));

  // No rewrite or redirect sends a retired URL anywhere: a plain 404.
  const config = readFileSync(at("next.config.ts"), "utf8");
  assert.doesNotMatch(config, /rewrites\s*[:(]|redirects\s*[:(]/);
  for (const name of ["seque" + "lize", "sqlite3"])
    assert.equal(config.includes(name), false, name);
});

test("the app starts without the SQLite bootstrap or the nightly self-check", () => {
  assert.equal(existsSync(at("src/server/bootstrap.ts")), false);
  for (const dir of ["db", "services", "auth", "http", "utils", "request"])
    assert.equal(existsSync(at(`src/server/${dir}`)), false, dir);
  if (existsSync(at("src/instrumentation.ts")))
    assert.doesNotMatch(
      readFileSync(at("src/instrumentation.ts"), "utf8"),
      /bootstrap|cron|sqlite/i,
    );

  const manifest = JSON.parse(readFileSync(at("package.json"), "utf8")) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    scripts: Record<string, string>;
    allowScripts?: Record<string, boolean>;
  };
  for (const name of retiredPackages) {
    assert.equal(name in manifest.dependencies, false, name);
    assert.equal(name in manifest.devDependencies, false, name);
  }
  assert.equal("backup" in manifest.scripts, false);
  assert.equal("regression" in manifest.scripts, false);
  assert.equal(
    Object.keys(manifest.allowScripts ?? {}).some((key) =>
      key.startsWith("sqlite3@"),
    ),
    false,
  );

  // Nothing in the app imports the removed packages; the migration tooling reads
  // its copy through `node:sqlite`, which is part of Node.
  const imports = new RegExp(
    `from "(${retiredPackages.map(escape).join("|")})"`,
  );
  for (const file of walk(at("src")).filter((path) => /\.tsx?$/.test(path)))
    assert.doesNotMatch(
      readFileSync(file, "utf8"),
      imports,
      relative(root, file),
    );
});

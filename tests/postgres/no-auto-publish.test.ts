import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Publishing is the one explicit act that changes what the world sees (FR16), so
// `feed_pointers` is written by one function (`switchFeedPointer`) that exactly
// three paths call: the job completion transaction, the owner's restore, and the
// migration import, which republishes the legacy bytes as the migrated record's
// first version (FR21/FR22). A fourth caller would publish on save, on sync, or on
// any future write path, and no runtime test can prove the absence of a writer
// that does not exist yet. This repository-level guard fails at the moment such a
// writer is introduced, and names the file that did it.
const root = fileURLToPath(new URL("../..", import.meta.url));
const roots = ["src", "scripts", "drizzle"];
const extensions = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".sql"]);

/** The only module allowed to write the table. */
const allowedWriters = ["src/infra/db/feed-access.ts"];
/** The only modules allowed to import the write function. */
const allowedCallers = [
  "src/infra/db/feed-jobs.ts",
  "src/infra/db/feed-history.ts",
  "src/infra/migration/feeds.ts",
];

// A statement writes the pointer table when the name right after the write verb
// is `feed_pointers` — bare, quoted, backticked, bracketed or schema-qualified,
// which is the shape the generated migration SQL uses. `only` and `table` are
// optional keywords the grammar allows before the name; `COPY` writes rows
// without ever naming a verb this pattern would otherwise see.
const writeVerbs =
  /\b(?:insert\s+into|merge\s+into|update|delete\s+from|truncate(?:\s+table)?|copy)\s+(?:only\s+)?/gi;
const nameReference =
  /\s*(?:"[^"\n]*"|`[^`\n]*`|\[[^\]\n]*\]|[A-Za-z_$][\w$]*)(?:\s*\.\s*(?:"[^"\n]*"|`[^`\n]*`|\[[^\]\n]*\]|[A-Za-z_$][\w$]*))*/y;
// A drizzle writer never spells the table out: `insert(feedPointers)`,
// `update(schema.feedPointers)`, `delete(feedPointers)`.
const builderCalls = /\b(?:insert|update|delete)\s*\(\s*([^()\n]*)\)/gi;

/** One line is enough to identify the statement in a failure message. */
function snippet(source: string, start: number): string {
  return source
    .slice(start, start + 200)
    .split("\n")[0]
    .trim();
}

/**
 * The source without its comments. A struck-through statement is documentation,
 * not a write, and counting it would train the next reader to ignore this guard.
 */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/**
 * The source without its string literals, for the builder scan only. The SQL scan
 * deliberately keeps them: in this codebase a statement *is* a string, so
 * stripping them would make the guard match nothing and pass. A builder call, by
 * contrast, names the table as an identifier — `"feedPointers"` in a message must
 * not look like one.
 */
function withoutStrings(source: string): string {
  return source.replace(
    /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g,
    '""',
  );
}

/** True when a table reference has `feed_pointers` as one of its segments. */
function namesPointerTable(reference: string): boolean {
  return reference
    .split(".")
    .map((part) =>
      part
        .trim()
        .replace(/^["`\[]/, "")
        .replace(/["`\]]$/, ""),
    )
    .some((part) => part.toLowerCase() === "feed_pointers");
}

/** A builder argument that names the pointer table, however it is qualified. */
function namesPointerBuilder(argument: string): boolean {
  const name = argument.toLowerCase();
  return name.includes("feedpointers") || name.includes("feed_pointers");
}

/** Every write statement the source text makes against `feed_pointers`. */
function pointerWrites(source: string): string[] {
  const code = withoutComments(source);
  const found: string[] = [];
  for (const verb of code.matchAll(writeVerbs)) {
    const start = (verb.index ?? 0) + verb[0].length;
    nameReference.lastIndex = start;
    const name = nameReference.exec(code);
    if (name && namesPointerTable(name[0]))
      found.push(snippet(code, verb.index ?? 0));
  }
  for (const call of withoutStrings(code).matchAll(builderCalls))
    if (namesPointerBuilder(call[1]))
      found.push(snippet(code, call.index ?? 0));
  return found;
}

/**
 * The names one file imports, split per statement so an unrelated import above a
 * schema import cannot be read as part of it. A namespace import of a schema
 * module counts as holding every table symbol in it.
 */
const importStatement =
  /\bimport\s+(?:type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g;

function importClauses(source: string): Array<[string, string]> {
  return [...withoutComments(source).matchAll(importStatement)].map((match) => [
    match[1],
    match[2],
  ]);
}

/**
 * The builder scan above cannot see through an alias (`import { feedPointers as
 * fp }`), so the import itself is what is restricted: only a module allowed to
 * write the table may hold its drizzle symbol. A namespace import is not caught
 * here — it does not name the symbol — but `schema.feedPointers` is an identifier
 * the builder scan does see.
 */
function importsPointerSymbol(source: string): boolean {
  return importClauses(source).some(([clause]) =>
    /\bfeedPointers\b/.test(clause),
  );
}

/** Whether a file imports `switchFeedPointer` from anywhere. */
function importsPointerWriter(source: string): boolean {
  return importClauses(source).some(([clause]) =>
    /\bswitchFeedPointer\b/.test(clause),
  );
}

/** Every source file under the scanned roots, in a stable order. */
async function sourceFiles(): Promise<string[]> {
  const files: string[] = [];
  async function walk(directory: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (extensions.has(entry.name.slice(entry.name.lastIndexOf("."))))
        files.push(path);
    }
  }
  for (const directory of roots) await walk(join(root, directory));
  return files;
}

test("the guard recognises pointer writes and ignores pointer reads", () => {
  // Every write shape — bare, quoted, schema-qualified (the form the generated
  // migration SQL uses), COPY, and drizzle builders — is a hit. Without this, a
  // stale or over-narrow pattern would pass the guard by matching nothing at all.
  for (const source of [
    "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1, $2)",
    "insert into only feed_pointers (user_asn_id) values ($1)",
    'INSERT INTO "public"."feed_pointers" (user_asn_id) VALUES ($1)',
    "UPDATE feed_pointers SET version_id = $2 WHERE user_asn_id = $1",
    'UPDATE "feed_pointers" SET version_id = $2',
    'UPDATE "public"."feed_pointers" SET version_id = $2',
    "DELETE FROM feed_pointers WHERE user_asn_id = $1",
    'DELETE FROM "public"."feed_pointers" WHERE user_asn_id = $1',
    "TRUNCATE feed_pointers",
    'TRUNCATE TABLE "public"."feed_pointers"',
    "MERGE INTO feed_pointers AS p USING source ON true WHEN MATCHED THEN DO NOTHING",
    "COPY feed_pointers (user_asn_id, version_id) FROM STDIN",
    'COPY "public"."feed_pointers" FROM STDIN',
    "await db.update(feedPointers).set({ versionId })",
    "await db.insert(schema.feedPointers).values({ userAsnId })",
    "await db.delete(feedPointers).where(eq(feedPointers.userAsnId, asnId))",
    // The shape a hand-written migration under drizzle/ would have.
    'UPDATE "public"."feed_pointers" SET version_id = NULL;',
  ])
    assert.deepEqual(
      pointerWrites(source).length,
      1,
      `a write was not recognised: ${source}`,
    );

  for (const source of [
    "SELECT version_id FROM feed_pointers WHERE user_asn_id = $1",
    'SELECT version_id FROM "public"."feed_pointers" WHERE user_asn_id = $1',
    "JOIN feed_pointers p ON p.user_asn_id = a.id",
    "await db.select().from(feedPointers)",
    "await db.select().from(schema.feedPointers)",
    'const table = "feed_pointers";',
    "// the pointer table is never updated here",
    "/* UPDATE feed_pointers SET version_id = $1 -- never happens */",
    "// COPY feed_pointers FROM STDIN",
  ])
    assert.deepEqual(
      pointerWrites(source),
      [],
      `a read or a comment was mistaken for a write: ${source}`,
    );
});

test("the pointer symbol is restricted at the import, not only in the text", () => {
  for (const source of [
    'import { feedPointers } from "./schema";',
    'import { users, feedPointers } from "../../src/infra/db/schema";',
    'import { feedPointers as pointers } from "../schema";',
    'import { users,\n  feedPointers } from "../schema";',
  ])
    assert.equal(importsPointerSymbol(source), true, source);

  for (const source of [
    'import { users, feedVersions } from "./schema";',
    'const x = "feedPointers";',
    "// import { feedPointers } from './schema'",
    "const feedPointers = 1;",
    'import * as schema from "../../src/infra/db/schema";',
  ])
    assert.equal(importsPointerSymbol(source), false, source);
});

test("feed_pointers has one writer module and exactly three callers", async (t) => {
  const files = await sourceFiles();
  // A walk that found nothing or only part of the tree would make the guard
  // vacuous, so the scan itself is asserted — including the migrations, where a
  // backfill or truncate would take effect without any application code.
  assert.ok(
    files.length > 50,
    `the source scan found only ${files.length} files under ${roots.join(", ")}/`,
  );
  assert.ok(
    files.some((file) => file.endsWith(".sql")),
    `the scan did not reach the migration SQL under ${roots.join(", ")}/`,
  );

  const writers: string[] = [];
  const violations: Array<{ file: string; statements: string[] }> = [];
  const callers: string[] = [];
  const symbolHolders: string[] = [];
  for (const file of files) {
    const source = await readFile(file, "utf8");
    const path = relative(root, file).split(sep).join("/");
    const statements = pointerWrites(source);
    if (statements.length > 0) {
      writers.push(path);
      if (!allowedWriters.includes(path))
        violations.push({ file: path, statements });
    }
    if (importsPointerWriter(source)) callers.push(path);
    if (importsPointerSymbol(source)) symbolHolders.push(path);
  }
  t.diagnostic(`feed_pointers write sites: ${writers.join(", ")}`);
  t.diagnostic(`feed_pointers writers imported by: ${callers.join(", ")}`);
  assert.deepEqual(
    violations,
    [],
    `feed_pointers may only be written by ${allowedWriters.join(" and ")}; ` +
      `these files write it too: ${violations
        .map((violation) => violation.file)
        .join(", ")}`,
  );
  // The writer module is not a list of names that happened to survive a rename:
  // it must still exist and still be the only place the statement appears.
  assert.deepEqual(writers.sort(), [...allowedWriters].sort());
  // The two publish paths call it, and nothing else does. This is the count that
  // matters: one shared statement with a third caller is still a third publisher.
  assert.deepEqual(
    callers.sort(),
    [...allowedCallers].sort(),
    `only ${allowedCallers.join(" and ")} may publish; ` +
      `these files call the switch too: ${callers
        .filter((file) => !allowedCallers.includes(file))
        .join(", ")}`,
  );
  // And no other file holds the drizzle table symbol, which would let it build a
  // write the text scan cannot see (an alias defeats `insert(fp)`).
  assert.deepEqual(
    symbolHolders,
    [],
    `only ${allowedWriters.join(" and ")} may import feedPointers; ` +
      `these files import it: ${symbolHolders.join(", ")}`,
  );
});

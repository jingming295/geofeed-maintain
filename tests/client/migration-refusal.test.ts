import assert from "node:assert/strict";
import test from "node:test";
import {
  migrationErrorMessage,
  migrationRefusalPrefixes,
} from "../../src/infra/db/migrate";

/*
 * `npm run pg:migrate` prints a P0001 verbatim only when its sentence starts
 * with a reviewed refusal prefix; any other text keeps the sanitized wording,
 * so a future `RAISE` that interpolates row data cannot reach the deploy log.
 */

const raised = (message: string, code = "P0001") =>
  Object.assign(new Error(message), { code });

const sanitized =
  "PostgreSQL operation failed; check connectivity, permissions and reviewed migrations. Connection details were suppressed.";

test("0024's refusal is the one allowlisted prefix", () => {
  assert.deepEqual(migrationRefusalPrefixes, ["Duplicate locations: "]);
});

test("an allowlisted P0001 is printed verbatim", () => {
  const message =
    "Duplicate locations: 1 city group(s) and 1 zipcode group(s) are identical ignoring case. Merge them by hand, then migrate again.";
  assert.equal(
    migrationErrorMessage(raised(message)),
    `Migration refused: ${message}`,
  );
});

test("any other P0001 keeps the sanitized wording", () => {
  for (const message of [
    "duplicate city: Kowloon (owner a@b.example)",
    " Duplicate locations: leading space",
    "Duplicate locations:no space",
    "",
  ])
    assert.equal(migrationErrorMessage(raised(message)), sanitized);
});

test("an allowlisted sentence under another SQLSTATE keeps the sanitized wording", () => {
  assert.equal(
    migrationErrorMessage(raised("Duplicate locations: 1", "23505")),
    sanitized,
  );
  assert.equal(
    migrationErrorMessage(new Error("Duplicate locations: 1")),
    sanitized,
  );
  assert.equal(
    migrationErrorMessage(raised("anything", "28P01")),
    "PostgreSQL authentication failed; check the configured credentials.",
  );
});

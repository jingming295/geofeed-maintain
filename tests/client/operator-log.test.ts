import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OperatorLog } from "../../src/components/app/operator-log";
import type { OperatorLogEvent } from "../../src/infra/db/overview";

function makeEvents(count: number): OperatorLogEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `signin:${index}`,
    kind: "signin",
    at: new Date(Date.UTC(2026, 11, 16, 12, count - index)),
    asNumber: null,
    version: null,
    lineCount: null,
    method: "two-step",
  }));
}

test("OperatorLog renders empty and failed states honestly", () => {
  const empty = renderToStaticMarkup(
    React.createElement(OperatorLog, { events: [], failed: false }),
  );
  assert.match(empty, /No events yet\./);
  assert.equal(empty.includes("<details"), false);

  const failed = renderToStaticMarkup(
    React.createElement(OperatorLog, { events: makeEvents(6), failed: true }),
  );
  assert.match(failed, /The log could not be loaded\./);
  assert.equal(failed.includes("<details"), false);
});

test("OperatorLog folds rows past five and keeps continuous list numbering", () => {
  const five = renderToStaticMarkup(
    React.createElement(OperatorLog, { events: makeEvents(5), failed: false }),
  );
  assert.equal(five.includes("<details"), false);
  assert.equal((five.match(/data-log-id=/g) ?? []).length, 5);

  const six = renderToStaticMarkup(
    React.createElement(OperatorLog, { events: makeEvents(6), failed: false }),
  );
  assert.equal(six.includes("<details"), true);
  assert.match(six, /Show 1 earlier/);
  assert.match(six, /<ol start="6"/);
  assert.equal((six.match(/data-log-id=/g) ?? []).length, 6);

  const twenty = renderToStaticMarkup(
    React.createElement(OperatorLog, {
      events: makeEvents(20),
      failed: false,
    }),
  );
  assert.match(twenty, /Show 15 earlier/);
  assert.match(twenty, /<ol start="6"/);
});

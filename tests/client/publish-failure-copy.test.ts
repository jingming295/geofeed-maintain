import assert from "node:assert/strict";
import test from "node:test";
import { jobMessage } from "../../src/components/catalog/asn-manager";
import {
  jobFailureMessage,
  type PublishJobView,
} from "../../src/lib/client/publish-job";
import {
  publishDeadlineExceededMessage,
  publishGenerationFailedMessage,
  publishStaleMessage,
  publishStoppedMessage,
  publishUpstreamUnavailableMessage,
} from "../../src/modules/catalog/messages";

/*
 * A failed job's sentence is chosen by its `failureCode`, never by the
 * server's text, on both publish surfaces: the Pending diff card
 * (`publish-job.ts`) and My ASNs (`asn-manager.tsx`, in its own style). A
 * code neither knows — an older or newer server — reads as "stopped".
 */

const failed = (failureCode: string | null): PublishJobView => ({
  id: "00000000-0000-4000-8000-000000000001",
  state: "failed",
  deadlineAt: "2026-11-25T00:01:00.000Z",
  receivedAt: "2026-11-25T00:00:00.000Z",
  failureCode: failureCode as PublishJobView["failureCode"],
  versionId: null,
});

test("a stale finish has its own sentence on the Pending diff card", () => {
  assert.equal(
    jobFailureMessage(failed("stale")),
    "This record changed while publishing, so nothing was published. Public content is unchanged. Publish again to include the change.",
  );
  assert.equal(jobFailureMessage(failed("stale")), publishStaleMessage);
});

test("a stale finish has its own sentence on My ASNs", () => {
  assert.equal(
    jobMessage(failed("stale")),
    "This record changed while publishing, so nothing was published, and the current feed is unchanged. Publish again to include the change.",
  );
});

test("the other three codes keep their sentences on the Pending diff card", () => {
  assert.equal(
    jobFailureMessage(failed("deadline_exceeded")),
    publishDeadlineExceededMessage,
  );
  assert.equal(
    jobFailureMessage(failed("upstream_unavailable")),
    publishUpstreamUnavailableMessage,
  );
  assert.equal(
    jobFailureMessage(failed("generation_failed")),
    publishGenerationFailedMessage,
  );
});

test("the other three codes keep their sentences on My ASNs", () => {
  assert.equal(
    jobMessage(failed("deadline_exceeded")),
    "Publishing did not finish within its 60-second limit. Nothing was published.",
  );
  assert.equal(
    jobMessage(failed("upstream_unavailable")),
    "The registry could not be reached, so nothing was published, and the current feed is unchanged; try again in a moment.",
  );
  assert.equal(
    jobMessage(failed("generation_failed")),
    "Publishing failed, and the current feed is unchanged.",
  );
});

test("an unknown or missing code reads as stopped on both surfaces", () => {
  for (const code of ["something_new", null]) {
    assert.equal(jobFailureMessage(failed(code)), publishStoppedMessage);
    assert.equal(
      jobMessage(failed(code)),
      "Publishing stopped. Nothing was published.",
    );
  }
});

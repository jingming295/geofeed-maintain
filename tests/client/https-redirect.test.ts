import assert from "node:assert/strict";
import test from "node:test";
import { resolveHttpsRedirect } from "../../src/server/https-redirect";

const origin = "https://geofeed.mcyuans.com";

test("redirects HTTP GET and HEAD for the configured HTTPS origin with 301", () => {
  for (const method of ["GET", "HEAD"]) {
    const decision = resolveHttpsRedirect({
      method,
      pathname: "/guides/what-is-a-geofeed",
      search: "?ref=test",
      headers: new Headers({
        host: "geofeed.mcyuans.com",
        "x-forwarded-proto": "http",
      }),
      configuredOrigin: origin,
    });
    assert.deepEqual(decision, {
      location: "https://geofeed.mcyuans.com/guides/what-is-a-geofeed?ref=test",
      status: 301,
    });
  }
});

test("uses 308 for non-GET/HEAD HTTP requests and falls back to CF-Visitor", () => {
  const decision = resolveHttpsRedirect({
    method: "POST",
    pathname: "/api/identity/login",
    search: "",
    headers: new Headers({
      host: "geofeed.mcyuans.com",
      "cf-visitor": '{"scheme":"http"}',
    }),
    configuredOrigin: origin,
  });
  assert.deepEqual(decision, {
    location: "https://geofeed.mcyuans.com/api/identity/login",
    status: 308,
  });
});

test("handles multi-value x-forwarded-proto and collapses protocol-relative paths", () => {
  const decision = resolveHttpsRedirect({
    method: "GET",
    pathname: "//evil.example/steal",
    search: "",
    headers: new Headers({
      host: "GEOFEED.MCYUANS.COM",
      "x-forwarded-proto": "http, https",
    }),
    configuredOrigin: origin,
  });
  assert.deepEqual(decision, {
    location: "https://geofeed.mcyuans.com/evil.example/steal",
    status: 301,
  });
});

test("passes through HTTPS requests, direct localhost traffic, other hosts, and HTTP origins", () => {
  const cases = [
    {
      label: "already HTTPS via x-forwarded-proto",
      headers: new Headers({
        host: "geofeed.mcyuans.com",
        "x-forwarded-proto": "https",
      }),
      configuredOrigin: origin,
    },
    {
      label: "already HTTPS via cf-visitor",
      headers: new Headers({
        host: "geofeed.mcyuans.com",
        "cf-visitor": '{"scheme":"https"}',
      }),
      configuredOrigin: origin,
    },
    {
      label: "direct localhost health check without forwarded proto",
      headers: new Headers({ host: "localhost:3000" }),
      configuredOrigin: origin,
    },
    {
      label: "different host header (never open-redirect)",
      headers: new Headers({
        host: "other.example",
        "x-forwarded-proto": "http",
      }),
      configuredOrigin: origin,
    },
    {
      label: "local HTTP configured origin",
      headers: new Headers({
        host: "127.0.0.1:3000",
        "x-forwarded-proto": "http",
      }),
      configuredOrigin: "http://127.0.0.1:3000",
    },
    {
      label: "missing configured origin",
      headers: new Headers({
        host: "geofeed.mcyuans.com",
        "x-forwarded-proto": "http",
      }),
      configuredOrigin: undefined,
    },
  ];

  for (const item of cases) {
    assert.equal(
      resolveHttpsRedirect({
        method: "GET",
        pathname: "/",
        search: "",
        headers: item.headers,
        configuredOrigin: item.configuredOrigin,
      }),
      null,
      item.label,
    );
  }
});

const HTTP_PROTO = "http";

type RedirectDecision = {
  location: string;
  status: 301 | 308;
};

function firstHeaderValue(value: string | null): string {
  return value ? value.split(",", 1)[0].trim().toLowerCase() : "";
}

function forwardedScheme(headers: Headers): string {
  const proto = firstHeaderValue(headers.get("x-forwarded-proto"));
  if (proto) return proto;
  const cfVisitor = headers.get("cf-visitor");
  if (!cfVisitor) return "";
  try {
    const parsed = JSON.parse(cfVisitor) as { scheme?: unknown };
    return typeof parsed.scheme === "string"
      ? parsed.scheme.trim().toLowerCase()
      : "";
  } catch {
    return "";
  }
}

function parseHttpsOrigin(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Redirects plain HTTP requests for the configured HTTPS origin to HTTPS.
 *
 * Only triggers when `IDENTITY_ORIGIN` is HTTPS, the proxy reports an `http`
 * visitor scheme (`X-Forwarded-Proto` or Cloudflare's `CF-Visitor`), and the
 * request `Host` matches the configured origin's host. Local dev, direct
 * `localhost` health checks, and alternate hostnames pass through untouched.
 */
export function resolveHttpsRedirect(input: {
  method: string;
  pathname: string;
  search: string;
  headers: Headers;
  configuredOrigin: string | undefined;
}): RedirectDecision | null {
  const targetOrigin = parseHttpsOrigin(input.configuredOrigin);
  if (!targetOrigin) return null;

  if (forwardedScheme(input.headers) !== HTTP_PROTO) return null;

  const requestHost =
    firstHeaderValue(input.headers.get("x-forwarded-host")) ||
    firstHeaderValue(input.headers.get("host"));
  if (requestHost !== targetOrigin.host.toLowerCase()) return null;

  // Collapse leading repeated slashes so a path like `//evil.example` can never
  // be interpreted as a protocol-relative URL by any client or parser.
  const safePath = input.pathname.replace(/^\/+/, "/") || "/";
  const target = new URL(`${safePath}${input.search}`, targetOrigin.origin);
  if (target.origin !== targetOrigin.origin) return null;

  const method = input.method.toUpperCase();
  const status = method === "GET" || method === "HEAD" ? 301 : 308;
  return { location: target.toString(), status };
}

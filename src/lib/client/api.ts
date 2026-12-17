/*
 * The JSON call the new Ledger surfaces share (story 8.7): `no-store` on
 * every answer (each one is a per-request fact), no referrer (none of the
 * manage routes need it), and a `null` body instead of a throw when the answer
 * is not JSON. The browser adds the same-origin `Origin` header to every POST
 * itself, which is the only cross-site guard these routes rely on.
 */

export type ApiResult = {
  code: number | string;
  /**
   * Why a failure happened, where a page must tell it apart from the rest of
   * its code: a location write's `retired_code`, or what is wrong with the
   * email setting that `field` names.
   */
  reason?: string;
  /** The email setting the server refused. */
  field?: string;
  /** With the reason `new_server`: the server the saved password is for. */
  savedHost?: unknown;
  /**
   * The stored spelling of the entry a duplicate city or zipcode add hit, as
   * the server sent it; read as untrusted (`locationAddFailureMessage`).
   */
  existing?: unknown;
  message?: string;
  data?: unknown;
};

/**
 * The shape `call` resolves to; shared with the older location-fields export.
 * `retryAfter` is the answer's `Retry-After` header, which a 429 on a task
 * route sets to the seconds its limit has left.
 */
export type ApiCall = {
  status: number;
  result: ApiResult | null;
  retryAfter?: string | null;
};

export async function call(path: string, init?: RequestInit): Promise<ApiCall> {
  const response = await fetch(path, {
    ...init,
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  const result = (await response.json().catch(() => null)) as ApiResult | null;
  // Only when the answer carries one, so every other call keeps its shape.
  const retryAfter = response.headers.get("Retry-After");
  return retryAfter === null
    ? { status: response.status, result }
    : { status: response.status, result, retryAfter };
}

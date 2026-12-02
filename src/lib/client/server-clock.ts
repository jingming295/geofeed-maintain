/*
 * The browser never needs its own clock to be right: everything it times
 * (an anchor's age, a job's deadline) is a server instant, so it reads them
 * against an estimate of the server's "now" instead of refusing a device whose
 * clock is a few seconds off. The server's instant lies inside the round trip
 * that carried it; the midpoint is the fairest estimate.
 */

/** How far the server's clock runs ahead of this browser's (negative: behind). */
export function serverOffsetMs(
  sentAt: number,
  receivedAt: number,
  serverTime: number,
): number {
  return serverTime + (receivedAt - sentAt) / 2 - receivedAt;
}

/** The server's "now", as this browser best knows it. */
export function serverNow(offsetMs: number): number {
  return Date.now() + offsetMs;
}

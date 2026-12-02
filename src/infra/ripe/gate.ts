/*
 * RIPEstat allows 8 concurrent requests per IP and asks every caller to name
 * itself with `sourceapp`. Every request this application makes goes through
 * the one gate of its process, and the limits of the two processes add up to 8:
 * one app and one worker per IP. Running more of either on one IP means
 * splitting the 8 again here.
 */
export const ripeInFlightLimits = { app: 3, worker: 5 } as const;

export type RipeRole = keyof typeof ripeInFlightLimits;

export const defaultRipeSourceApp = "geofeed-maintain";

/**
 * `RIPE_SOURCE_APP`, the identifier RIPEstat asks for. Set-but-empty means the
 * default, like the other RIPE knobs, and an invalid value is refused.
 */
export function readRipeSourceApp(
  env: Record<string, string | undefined> = process.env,
): string {
  const value = env.RIPE_SOURCE_APP || defaultRipeSourceApp;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value))
    throw new Error(
      "RIPE_SOURCE_APP must be 1..64 letters, digits, hyphens or underscores.",
    );
  return value;
}

type Waiter = () => void;

/**
 * At most `limit` runs at once, first come, first served; a run asked for with
 * `first` goes ahead of the waiting runs that were not. A run holds its slot
 * from the moment `work` is called until it settles, whatever the outcome.
 */
export class RipeGate {
  private inFlight = 0;
  private readonly firstQueue: Waiter[] = [];
  private readonly queue: Waiter[] = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1)
      throw new Error("Invalid RIPE gate limit.");
  }

  /**
   * Rejects with the signal's reason, without calling `work`, when the signal
   * ends before a slot is free. Once `work` runs, the signal is its business.
   */
  async run<T>(
    signal: AbortSignal,
    work: () => Promise<T>,
    options: { first?: boolean } = {},
  ): Promise<T> {
    await this.acquire(signal, options.first ? this.firstQueue : this.queue);
    try {
      // The slot may have been handed over right before the signal ended.
      signal.throwIfAborted();
      return await work();
    } finally {
      this.release();
    }
  }

  private async acquire(signal: AbortSignal, queue: Waiter[]): Promise<void> {
    signal.throwIfAborted();
    // A free slot means nobody waits: a released one is handed straight on.
    if (this.inFlight < this.limit) {
      this.inFlight++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        queue.splice(queue.indexOf(waiter), 1);
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
    });
  }

  private release(): void {
    const next = this.firstQueue.shift() ?? this.queue.shift();
    // The slot passes on as it is, so nobody can slip in between.
    if (next) next();
    else this.inFlight--;
  }
}

// On `globalThis`, because a bundle may load this module more than once and
// each copy would otherwise bring a gate of its own.
const gateKey = Symbol.for("geofeed.ripe-gate");

/** The process's one gate. A process has one role, so asking for both throws. */
export function ripeGate(role: RipeRole): RipeGate {
  const holder = globalThis as {
    [gateKey]?: { role: RipeRole; gate: RipeGate };
  };
  const held = (holder[gateKey] ??= {
    role,
    gate: new RipeGate(ripeInFlightLimits[role]),
  });
  if (held.role !== role)
    throw new Error(
      `This process already has the RIPE gate of the ${held.role}.`,
    );
  return held.gate;
}

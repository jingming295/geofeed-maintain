import type {
  PrefixLookup,
  PrefixOverview,
} from "../../modules/publication/ports/generator";
import { UpstreamUnavailable } from "../../modules/publication/domain/job";
import { parseCidr } from "../../modules/catalog/domain/prefix";
import { defaultRipeSourceApp, type RipeGate } from "./gate";

export type RipeOverviewConfig = {
  /** Full prefix-overview endpoint; overridable so tests never call RIPE. */
  url: string;
  /** Per-attempt bound; the caller's signal bounds the run as a whole. */
  timeoutMs: number;
  /** Total attempts, 1..5. */
  maxRetry: number;
  /** The process's gate; without one (tests, the load test) nothing waits. */
  gate?: RipeGate;
  /** The identifier RIPEstat asks for; the default one when absent. */
  sourceApp?: string;
};

export const defaultRipeOverviewUrl =
  "https://stat.ripe.net/data/prefix-overview/data.json";

const delay = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** A network written exactly: no padding, no host bits, nothing else. */
function isNetwork(value: unknown): boolean {
  try {
    return parseCidr(value) === value;
  } catch {
    return false;
  }
}

/**
 * Validates one `prefix-overview` body down to what the split needs. A missing
 * `related_prefixes` is the legacy reading — no related prefixes — because that
 * is how the old generator treated it; a field that is present but is not a list
 * of networks is still an error, never an empty set. Treating an unparseable
 * answer as "nothing is announced by others" would let this feed claim /24s that
 * another network announces (AD-12), and treating a missing one as fatal failed a
 * whole generation over a single odd prefix.
 */
export function parsePrefixOverview(body: unknown): PrefixOverview {
  const data = (body as { data?: unknown } | null)?.data;
  if (!data || typeof data !== "object")
    throw new Error("RIPE prefix-overview returned no data.");
  const related = (data as { related_prefixes?: unknown }).related_prefixes;
  if (
    related !== undefined &&
    (!Array.isArray(related) || !related.every(isNetwork))
  )
    throw new Error("RIPE prefix-overview returned unusable related prefixes.");
  const asns = (data as { asns?: unknown }).asns;
  let originAsn: string | null = null;
  const first = Array.isArray(asns) ? asns[0] : undefined;
  const value =
    first && typeof first === "object"
      ? (first as { asn?: unknown }).asn
      : undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
    originAsn = String(value);
  else if (typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value))
    originAsn = value;
  return {
    relatedPrefixes: (related as string[] | undefined) ?? [],
    originAsn,
  };
}

/**
 * RIPE Stat client for the `/24` split. Every attempt is capped by the per-request
 * timeout and the whole loop by the caller's signal, which the worker derives
 * from the job's remaining budget — a slow upstream ends the job, it does not
 * extend it. An attempt waits for its slot in the gate first and holds it until
 * the body is read; its timeout starts with the slot, and no pause holds one.
 *
 * Transport faults are labelled as such: a refused connection, a non-2xx answer
 * and either timeout raise `UpstreamUnavailable`, which the job records with the
 * failure code of the same name. An answer that arrived but does not parse is a
 * plain error instead — the registry was reachable, the answer is unusable — so
 * it stays a generation fault and is not retried.
 */
export class RipePrefixOverview implements PrefixLookup {
  constructor(private readonly config: RipeOverviewConfig) {
    if (
      !Number.isInteger(config.maxRetry) ||
      config.maxRetry < 1 ||
      config.maxRetry > 5 ||
      !Number.isInteger(config.timeoutMs) ||
      config.timeoutMs < 100 ||
      config.timeoutMs > 120_000
    )
      throw new Error("Invalid RIPE prefix-overview configuration.");
  }

  async overview(
    resource: string,
    signal: AbortSignal,
  ): Promise<PrefixOverview> {
    const url = new URL(this.config.url);
    url.searchParams.set("resource", resource);
    url.searchParams.set("min_peers_seeing", "2");
    url.searchParams.set(
      "sourceapp",
      this.config.sourceApp ?? defaultRipeSourceApp,
    );
    const { gate } = this.config;
    let lastError: UpstreamUnavailable = new UpstreamUnavailable();
    for (let attempt = 1; attempt <= this.config.maxRetry; attempt++) {
      // The caller's budget wins: if it is gone, no attempt is started.
      signal.throwIfAborted();
      const request = async (): Promise<string> => {
        const timed = AbortSignal.timeout(this.config.timeoutMs);
        let response: Response;
        try {
          response = await fetch(url, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.any([signal, timed]),
          });
        } catch {
          if (signal.aborted) throw signal.reason;
          throw new UpstreamUnavailable();
        }
        if (!response.ok) {
          // An unread body would keep the request open past its slot.
          await response.body?.cancel().catch(() => undefined);
          throw new UpstreamUnavailable();
        }
        try {
          return await response.text();
        } catch {
          if (signal.aborted) throw signal.reason;
          throw new UpstreamUnavailable();
        }
      };
      try {
        // Parsed outside the gate and transport guard: a body this feed cannot
        // use is the answer's fault, not the connection's.
        const text = await (gate ? gate.run(signal, request) : request());
        return parsePrefixOverview(JSON.parse(text));
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (!(error instanceof UpstreamUnavailable))
          // Unparseable body or unusable field: retrying the same request would
          // fetch the same answer, so it surfaces as itself.
          throw error;
        lastError = error;
        if (attempt < this.config.maxRetry) await delay(1000 * attempt, signal);
      }
    }
    throw lastError;
  }
}

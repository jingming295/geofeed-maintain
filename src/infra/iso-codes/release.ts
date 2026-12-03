import {
  DictionaryFailure,
  isReleaseVersion,
  latestReleaseVersion,
  parseRelease,
  type IsoRelease,
} from "../../modules/catalog/domain/dictionary";
import type { IsoCodesReleases } from "../../modules/catalog/ports/dictionary";

export type IsoCodesConfig = {
  /**
   * Where the iso-codes repository's GitLab lives, without a trailing slash.
   * Server configuration only (`ISO_CODES_URL`); overridable so tests never
   * call salsa, and never taken from a request.
   */
  url: string;
  /** Per-attempt bound; the caller's signal bounds the run as a whole. */
  timeoutMs: number;
  /** Total attempts per request, 1..5. */
  maxRetry: number;
};

export const defaultIsoCodesUrl = "https://salsa.debian.org";

/**
 * The most each answer may be, checked against the declared length and against
 * what is actually read: the tag list and ISO 3166-1 are tens of kilobytes,
 * ISO 3166-2 about half a megabyte (iso-codes 4.20.1).
 */
export const isoCodesByteCaps = {
  tags: 1024 * 1024,
  countries: 1024 * 1024,
  subdivisions: 8 * 1024 * 1024,
} as const;

// The official repository. The tag list asks for version order, newest first,
// with 100 entries per page so pre-release or non-release tags cannot crowd out
// the latest release from GitLab's default 20-item page, although the newest
// release is decided by number in the domain either way. GitLab's Releases stop
// in 2018, so tags are the source of truth.
const project = "iso-codes-team/iso-codes";
const tagsPath = `/api/v4/projects/${encodeURIComponent(project)}/repository/tags?order_by=version&sort=desc&per_page=100`;
const filePath = (version: string, file: string) =>
  `/${project}/-/raw/v${version}/data/${file}`;

/**
 * The environment form of the adapter's configuration, read where the adapter
 * is composed. Set-but-empty is absent, like the other upstream knobs, so a
 * deployment template that writes `ISO_CODES_URL=` means the default. The
 * timeout and the attempts are fixed: 15 seconds per attempt, two attempts.
 */
export function readIsoCodesConfig(
  env: Record<string, string | undefined> = process.env,
): IsoCodesConfig {
  const value = env.ISO_CODES_URL || defaultIsoCodesUrl;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("ISO_CODES_URL must be an absolute URL.");
  }
  // A bare `?` or `#` leaves `search` and `hash` empty yet still ends the base
  // URL (every request would go to `…/?/api/…`), so the delimiter itself is
  // refused: `href` keeps it even when nothing follows.
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    /[?#]/.test(parsed.href)
  )
    throw new Error(
      "ISO_CODES_URL must be an HTTP(S) URL without credentials, query or fragment.",
    );
  return {
    url: parsed.href.replace(/\/+$/, ""),
    timeoutMs: 15_000,
    maxRetry: 2,
  };
}

// An abort resolves the pause: the loop's own `aborted` check then ends the run
// with the sanitized failure, instead of an abort reason escaping from a timer.
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

const invalidRelease = () => new DictionaryFailure("invalid_release");

/**
 * The body as text, read no further than `cap` bytes. An oversized answer is a
 * release that fails validation, not a transport fault, so it is never retried;
 * a read that breaks off midway is a transport fault and propagates as one.
 */
async function cappedText(response: Response, cap: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > cap) {
    await response.body?.cancel().catch(() => undefined);
    throw invalidRelease();
  }
  const reader = response.body?.getReader();
  if (!reader) throw invalidRelease();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > cap) {
        void reader.cancel().catch(() => undefined);
        throw invalidRelease();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    throw invalidRelease();
  }
}

/**
 * The iso-codes client: the newest release tag, and the two ISO 3166 files at a
 * tag. Every request is bounded by the per-attempt timeout and the whole run by
 * the caller's signal. A timeout, a connection error, a redirect or any status
 * other than 200 is retried and then answers `upstream_unavailable`; an answer
 * that was read but is oversized, not UTF-8, not JSON or not a valid release
 * answers `invalid_release` at once, because reading the same bytes again would
 * not make them valid.
 */
export class IsoCodesReleaseSource implements IsoCodesReleases {
  constructor(private readonly config: IsoCodesConfig) {
    if (
      typeof config.url !== "string" ||
      !/^https?:\/\//.test(config.url) ||
      config.url.endsWith("/") ||
      !Number.isInteger(config.maxRetry) ||
      config.maxRetry < 1 ||
      config.maxRetry > 5 ||
      !Number.isInteger(config.timeoutMs) ||
      config.timeoutMs < 100 ||
      config.timeoutMs > 120_000
    )
      throw new Error("Invalid iso-codes configuration.");
  }

  async latest(signal: AbortSignal): Promise<string> {
    return latestReleaseVersion(
      await this.json(tagsPath, isoCodesByteCaps.tags, signal),
    );
  }

  async release(version: string, signal: AbortSignal): Promise<IsoRelease> {
    // The version names a path segment, so only a release version may reach the
    // URL; the domain validates the files themselves.
    if (!isReleaseVersion(version)) throw invalidRelease();
    // Both files at once: the first failure ends the other download too.
    const both = new AbortController();
    const linked = AbortSignal.any([signal, both.signal]);
    try {
      const [countries, subdivisions] = await Promise.all([
        this.json(
          filePath(version, "iso_3166-1.json"),
          isoCodesByteCaps.countries,
          linked,
        ),
        this.json(
          filePath(version, "iso_3166-2.json"),
          isoCodesByteCaps.subdivisions,
          linked,
        ),
      ]);
      return parseRelease(version, countries, subdivisions);
    } finally {
      both.abort();
    }
  }

  private async json(
    path: string,
    cap: number,
    signal: AbortSignal,
  ): Promise<unknown> {
    const url = `${this.config.url}${path}`;
    for (let attempt = 1; attempt <= this.config.maxRetry; attempt++) {
      // The caller's budget wins: an exhausted signal starts no further attempt,
      // and a pause that was cut short lands here rather than in the catch below.
      if (signal.aborted) throw new DictionaryFailure("upstream_unavailable");
      try {
        const response = await fetch(url, {
          headers: { Accept: "application/json" },
          // A release is read from the configured host or not at all.
          redirect: "error",
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(this.config.timeoutMs),
          ]),
        });
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`HTTP ${response.status}`);
        }
        const text = await cappedText(response, cap);
        try {
          return JSON.parse(text);
        } catch {
          throw invalidRelease();
        }
      } catch (error) {
        if (error instanceof DictionaryFailure) throw error;
        if (signal.aborted || attempt === this.config.maxRetry)
          throw new DictionaryFailure("upstream_unavailable");
        await pause(1000 * attempt, signal);
      }
    }
    // Unreachable: the last attempt either returns or throws above.
    throw new DictionaryFailure("upstream_unavailable");
  }
}

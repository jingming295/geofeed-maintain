import os from "node:os";
import type { PoolClient } from "pg";
import { dataDirectory, feedStorageRoot } from "../feed-store/root";

/**
 * One measurement distribution. Percentiles are computed from the samples that
 * were actually recorded — nearest rank over the sorted array, no interpolation
 * and no model — so every number in a report can be recomputed from its own
 * sample list. All values are milliseconds.
 */
export type Distribution = {
  count: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
};

/** Sub-microsecond noise is not a fact worth printing. */
const round = (value: number): number => Math.round(value * 1000) / 1000;

/**
 * The nearest-rank percentile: the smallest sample at or above the requested
 * rank. `p` is 0 < p ≤ 100, and an empty sample set is a caller defect rather
 * than a distribution of zero.
 */
export function percentile(samples: number[], p: number): number {
  if (samples.length === 0)
    throw new Error("A percentile needs at least one sample.");
  if (!Number.isFinite(p) || p <= 0 || p > 100)
    throw new Error("A percentile must be in (0, 100].");
  const sorted = [...samples].sort((left, right) => left - right);
  // rank = ceil(p/100 × n), and nearest rank is rank − 1 in a 1-based list.
  const rank = Math.max(
    1,
    Math.min(sorted.length, Math.ceil((p / 100) * sorted.length)),
  );
  return sorted[rank - 1];
}

export function distribution(samples: number[]): Distribution {
  if (samples.length === 0)
    throw new Error("A distribution needs at least one sample.");
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    count: sorted.length,
    minMs: round(sorted[0]),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    maxMs: round(sorted[sorted.length - 1]),
  };
}

/**
 * A distribution over the samples that exist, or `null` when there are none —
 * "no job started" is not a zero-millisecond distribution.
 */
export function optionalDistribution(samples: number[]): Distribution | null {
  return samples.length === 0 ? null : distribution(samples);
}

/**
 * Collects the elapsed times of one repeated operation. A sample is only added
 * after the operation returned, so a failed attempt never becomes a fast one.
 */
export class SampleCollector {
  private readonly samples: number[] = [];

  add(elapsedMs: number): void {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0)
      throw new Error("A sample must be a non-negative duration.");
    this.samples.push(elapsedMs);
  }

  get count(): number {
    return this.samples.length;
  }

  get values(): readonly number[] {
    return this.samples;
  }

  distribution(): Distribution {
    return distribution(this.samples);
  }
}

/**
 * The facts every number in the report is conditioned on: the process, the
 * cores and memory it had, the database that answered, and the storage roots the
 * deployment configures. Nothing here is a credential. The scratch feed tree a
 * run actually writes to is reported separately, because a run never writes into
 * the deployment's own trees.
 */
export type ResourceFacts = {
  nodeVersion: string;
  platform: string;
  cpuModel: string;
  cpuCount: number;
  totalMemoryBytes: number;
  database: string;
  postgresServerVersion: string;
  postgresVersion: string;
  storage: { feeds: string; dataDir: string };
};

export async function resourceFacts(
  client: Pick<PoolClient, "query">,
  env: Record<string, string | undefined> = process.env,
): Promise<ResourceFacts> {
  const version = (
    await client.query<{ version: string }>("SELECT version() AS version")
  ).rows[0].version;
  const server = (
    await client.query<{ server_version: string }>("SHOW server_version")
  ).rows[0].server_version;
  const database = (
    await client.query<{ name: string }>("SELECT current_database() AS name")
  ).rows[0].name;
  return {
    nodeVersion: process.version,
    platform: `${process.platform} ${process.arch}`,
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    cpuCount: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    database,
    postgresServerVersion: server,
    postgresVersion: version,
    storage: {
      feeds: feedStorageRoot(env),
      dataDir: dataDirectory(env),
    },
  };
}

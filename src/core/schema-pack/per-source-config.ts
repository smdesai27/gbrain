// Tier-3 of the pack resolution chain: per-source DB config overrides.
//
// THE GAP THIS CLOSES. `registry.ts` has documented tier 3 as
// "Per-source DB config key `schema_pack.source.<id>`" since v0.38 and
// carries the resolution branch for it (`input.perSourceDb?.has(sourceId)`);
// `load-active.ts` threads the field through `buildResolutionInput`.
// But NOTHING ever built the map, so the branch was unreachable in
// production — the only writers were two unit tests. From the user's
// side the failure was worse than silent: `gbrain config set
// schema_pack.source.<id> <pack>` REJECTED the key as unknown, and with
// `--force` printed "Nothing in gbrain reads this", which was true.
//
// Two other readers of the same key already exist and hand-rolled their
// own lookups — `src/core/skillpack/brain-resident-locate.ts`
// (`activeSchemaPackForSource`) and the `schema_pack_source_drift` doctor
// check. Neither feeds the resolver, so a brain could report per-source
// drift in `gbrain doctor` while every actual query used the brain-wide
// pack.
//
// This module is the single reader that feeds the resolver. It uses the
// typed `listConfigKeys` / `getConfig` engine API rather than raw SQL so
// it stays engine-parity-safe (PGLite + Postgres) by construction.

import type { BrainEngine } from '../engine.ts';

/** DB-config key prefix carrying per-source pack overrides. */
export const PER_SOURCE_PACK_KEY_PREFIX = 'schema_pack.source.' as const;

/** The config key holding `sourceId`'s pack override. */
export function perSourcePackKey(sourceId: string): string {
  return `${PER_SOURCE_PACK_KEY_PREFIX}${sourceId}`;
}

/**
 * Read every `schema_pack.source.<id>` override into a `sourceId → packName`
 * map for `resolveActivePackName`'s tier-3 branch.
 *
 * Fail-soft: any engine error (no `config` table on a pre-migration brain,
 * a thin-client with no local DB, a transient connection drop) yields an
 * EMPTY map, which resolves exactly as it did before this existed — tier 4
 * (brain-wide `schema_pack`) and below. A per-source override is a
 * preference, never a security boundary, so degrading to the brain-wide
 * pack is the correct failure mode; throwing would take down every read
 * that touches the resolver.
 *
 * Blank values are skipped so `config set schema_pack.source.x ""` reads as
 * "no override" instead of resolving to a pack named the empty string.
 */
export async function loadPerSourcePackOverrides(
  engine: Pick<BrainEngine, 'listConfigKeys' | 'getConfig'> | undefined | null,
): Promise<ReadonlyMap<string, string>> {
  const out = new Map<string, string>();
  if (!engine) return out;
  try {
    const keys = await engine.listConfigKeys(PER_SOURCE_PACK_KEY_PREFIX);
    for (const key of keys) {
      const sourceId = key.slice(PER_SOURCE_PACK_KEY_PREFIX.length);
      if (!sourceId) continue;
      const value = (await engine.getConfig(key))?.trim();
      if (value) out.set(sourceId, value);
    }
  } catch {
    return new Map();
  }
  return out;
}

// Tier-3 per-source pack override (`schema_pack.source.<id>`).
//
// Regression cover for the second wiring gap: `registry.ts` documented and
// implemented tier 3 (`input.perSourceDb`), `load-active.ts` threaded the
// field — and nothing ever populated the map, so the branch was
// unreachable outside two unit tests. `gbrain config set
// schema_pack.source.<id> <pack>` also rejected the key as unknown.
//
// These tests pin: the key is accepted, the reader builds the map, and the
// resolver + the read-side consumers (`loadActivePackBestEffort`, which is
// what `gbrain schema stats --source <id>` goes through) honor it.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import {
  loadPerSourcePackOverrides,
  perSourcePackKey,
  PER_SOURCE_PACK_KEY_PREFIX,
} from '../src/core/schema-pack/per-source-config.ts';
import { loadActivePackBestEffort } from '../src/core/schema-pack/best-effort.ts';
import { loadActivePackForOp } from '../src/core/schema-pack/op-trust-gate.ts';
import { runStatsCore } from '../src/core/schema-pack/stats.ts';
import { KNOWN_CONFIG_KEY_PREFIXES } from '../src/core/config.ts';
import {
  __setPackLocatorForTests,
  _resetPackLocatorForTests,
} from '../src/core/schema-pack/load-active.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let tmpDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  _resetPackCacheForTests();
  _resetPackLocatorForTests();
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-per-source-pack-'));
});

afterEach(() => {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* swallow */ }
  _resetPackLocatorForTests();
  _resetPackCacheForTests();
});

function seedPacks(names: string[]): void {
  const paths = new Map<string, string>();
  for (const name of names) {
    const dir = join(tmpDir, name);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'pack.yaml');
    writeFileSync(path, `api_version: gbrain-schema-pack-v1
name: ${name}
version: 1.0.0
description: ""
gbrain_min_version: 0.38.0
extends: null
borrow_from: []
page_types:
  - name: ${name.replace(/[^a-z0-9]/g, '')}type
    primitive: entity
    path_prefixes:
      - ${name}/
    aliases: []
    extractable: false
    expert_routing: false
link_types: []
frontmatter_links: []
takes_kinds:
  - fact
  - take
  - bet
  - hunch
enrichable_types: []
filing_rules: []
`, 'utf-8');
    paths.set(name, path);
  }
  __setPackLocatorForTests((name) => paths.get(name) ?? null);
}

function ctxOf(sourceId?: string): OperationContext {
  return {
    engine,
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    dryRun: false,
    remote: false,
    sourceId,
  } as unknown as OperationContext;
}

async function ensureSource(id: string): Promise<void> {
  if (id === 'default') return;
  await engine.executeRaw(
    `INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`,
    [id],
  );
}

// ── config-key registration ─────────────────────────────────────────────

describe('schema_pack.source.<id> is a known config key', () => {
  it('is registered as a known prefix so `config set` accepts it without --force', () => {
    expect(KNOWN_CONFIG_KEY_PREFIXES).toContain(PER_SOURCE_PACK_KEY_PREFIX);
    expect(KNOWN_CONFIG_KEY_PREFIXES.some(p => perSourcePackKey('wiki').startsWith(p))).toBe(true);
  });
});

// ── the reader ──────────────────────────────────────────────────────────

describe('loadPerSourcePackOverrides', () => {
  it('returns an empty map when nothing is configured', async () => {
    expect((await loadPerSourcePackOverrides(engine)).size).toBe(0);
  });

  it('builds sourceId → packName from the config table', async () => {
    await engine.setConfig(perSourcePackKey('wiki'), 'pack-alpha');
    await engine.setConfig(perSourcePackKey('notes'), 'pack-beta');
    const map = await loadPerSourcePackOverrides(engine);
    expect(map.get('wiki')).toBe('pack-alpha');
    expect(map.get('notes')).toBe('pack-beta');
    expect(map.size).toBe(2);
  });

  it('ignores unrelated config keys, including the brain-wide schema_pack', async () => {
    await engine.setConfig('schema_pack', 'pack-brainwide');
    await engine.setConfig('search.mode', 'balanced');
    await engine.setConfig(perSourcePackKey('wiki'), 'pack-alpha');
    const map = await loadPerSourcePackOverrides(engine);
    expect([...map.keys()]).toEqual(['wiki']);
  });

  it('skips blank values rather than resolving to an empty pack name', async () => {
    await engine.setConfig(perSourcePackKey('wiki'), '   ');
    expect((await loadPerSourcePackOverrides(engine)).size).toBe(0);
  });

  it('fails soft to an empty map when the engine throws', async () => {
    const broken = {
      listConfigKeys: async () => { throw new Error('no config table'); },
      getConfig: async () => null,
    };
    expect((await loadPerSourcePackOverrides(broken)).size).toBe(0);
  });

  it('returns an empty map for a missing engine (thin client)', async () => {
    expect((await loadPerSourcePackOverrides(undefined)).size).toBe(0);
  });
});

// ── end to end through the read path ────────────────────────────────────

describe('per-source override drives the resolved pack', () => {
  it('loadActivePackBestEffort honors schema_pack.source.<id>', async () => {
    await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
      seedPacks(['pack-alpha', 'pack-beta']);
      await ensureSource('wiki');
      await engine.setConfig(perSourcePackKey('wiki'), 'pack-beta');

      const scoped = await loadActivePackBestEffort(ctxOf('wiki'));
      expect(scoped?.manifest.name).toBe('pack-beta');
    });
  });

  it('a source with NO override is unaffected', async () => {
    await withEnv({ GBRAIN_SCHEMA_PACK: 'pack-alpha' }, async () => {
      seedPacks(['pack-alpha', 'pack-beta']);
      await ensureSource('wiki');
      await ensureSource('notes');
      await engine.setConfig(perSourcePackKey('wiki'), 'pack-beta');

      // env var (tier 2) still wins over per-source (tier 3) for BOTH.
      expect((await loadActivePackBestEffort(ctxOf('wiki')))?.manifest.name).toBe('pack-alpha');
      expect((await loadActivePackBestEffort(ctxOf('notes')))?.manifest.name).toBe('pack-alpha');
    });
  });

  it('per-source (tier 3) beats the env var only when the env var is unset', async () => {
    await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
      seedPacks(['pack-alpha', 'pack-beta']);
      await ensureSource('wiki');
      await ensureSource('notes');
      await engine.setConfig(perSourcePackKey('wiki'), 'pack-beta');

      expect((await loadActivePackBestEffort(ctxOf('wiki')))?.manifest.name).toBe('pack-beta');
      // 'notes' has no override → falls through to the default chain.
      expect((await loadActivePackBestEffort(ctxOf('notes')))?.manifest.name).not.toBe('pack-beta');
    });
  });

  it('the federated divergence check SEES per-source overrides', async () => {
    // Two sources carrying different overrides must trip the federated
    // trust gate. Before the map was populated, both resolved through
    // tier 4 and below and looked identical — the one divergence the
    // check could not see was the one it exists to catch.
    await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
      seedPacks(['pack-alpha', 'pack-beta']);
      await ensureSource('wiki');
      await ensureSource('notes');
      await engine.setConfig(perSourcePackKey('wiki'), 'pack-alpha');
      await engine.setConfig(perSourcePackKey('notes'), 'pack-beta');

      const federatedCtx = {
        engine,
        config: {},
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        dryRun: false,
        remote: true,
        auth: { clientId: 'test', scopes: ['read'], allowedSources: ['wiki', 'notes'] },
      } as unknown as OperationContext;

      await expect(loadActivePackForOp(federatedCtx, {})).rejects.toThrow(/distinct packs/);
    });
  });

  it('`schema stats --source <id>` reports the overridden pack identity', async () => {
    await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
      seedPacks(['pack-alpha', 'pack-beta']);
      await ensureSource('wiki');
      await engine.setConfig(perSourcePackKey('wiki'), 'pack-beta');

      const result = await runStatsCore(ctxOf('wiki'), { sourceId: 'wiki' });
      expect(result.pack_identity).toContain('pack-beta@');
    });
  });
});

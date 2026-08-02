// Pack-declared `frontmatter_links` → graph edges.
//
// Regression cover for the wiring gap: `SchemaPackManifestSchema` accepted
// `frontmatter_links`, `merge.ts` inherited it, `lint-rules.ts` validated it
// and `schema_graph` rendered it — but `extractFrontmatterLinks` only ever
// walked the hardcoded `FRONTMATTER_LINK_MAP`, so a pack author's rule
// produced ZERO links. These tests pin the end-to-end path:
// pack manifest → packFrontmatterLinkRules → extractFrontmatterLinks →
// put_page auto-link → rows in `links`.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { operationsByName } from '../src/core/operations.ts';
import { packFrontmatterLinkRules } from '../src/core/schema-pack/frontmatter-links.ts';
import { extractFrontmatterLinks, type SlugResolver } from '../src/core/link-extraction.ts';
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
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-fm-links-test-'));
});

afterEach(() => {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* swallow */ }
  _resetPackLocatorForTests();
  _resetPackCacheForTests();
});

// ── Fixtures ────────────────────────────────────────────────────────────

/**
 * A pack shaped like the real-world reproducer: a `project` type whose
 * pages carry a `domains:` frontmatter list, and `topic` pages living
 * under `domains/`. Placeholder vocabulary only.
 */
const PACK_BODY = `api_version: gbrain-schema-pack-v1
name: fmlinks-pack
version: 1.0.0
description: ""
gbrain_min_version: 0.38.0
extends: null
borrow_from: []
page_types:
  - name: project
    primitive: entity
    path_prefixes:
      - projects/
    aliases: []
    extractable: false
    expert_routing: false
  - name: topic
    primitive: concept
    path_prefixes:
      - domains/
    aliases: []
    extractable: false
    expert_routing: false
  - name: crew
    primitive: entity
    path_prefixes:
      - roster/
    aliases: []
    extractable: false
    expert_routing: false
link_types:
  - name: about
    inference:
      target_type: topic
  - name: staffed_by
    inference:
      target_type: crew
frontmatter_links:
  - page_type: project
    fields: [domains]
    link_type: about
  - page_type: project
    fields: [squad]
    link_type: staffed_by
takes_kinds:
  - fact
  - take
  - bet
  - hunch
enrichable_types: []
filing_rules: []
`;

function seedPack(body = PACK_BODY, packName = 'fmlinks-pack'): void {
  const dir = join(tmpDir, packName);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'pack.yaml');
  writeFileSync(path, body, 'utf-8');
  __setPackLocatorForTests((name) => (name === packName ? path : null));
}

function ctxOf(opts: { sourceId?: string } = {}): OperationContext {
  return {
    engine,
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    dryRun: false,
    remote: false,          // trusted local caller — auto-link runs
    sourceId: opts.sourceId,
  } as unknown as OperationContext;
}

async function ensureSource(id: string): Promise<void> {
  if (id === 'default') return;
  await engine.executeRaw(
    `INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`,
    [id],
  );
}

async function seedPage(slug: string, opts: { type?: string; sourceId?: string; title?: string } = {}): Promise<void> {
  const sourceId = opts.sourceId ?? 'default';
  await ensureSource(sourceId);
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, source_path, type, title, compiled_truth, timeline, content_hash)
     VALUES ($1, $2, $3, $4, $5, '', '', '')`,
    [slug, sourceId, `${slug}.md`, opts.type ?? '', opts.title ?? slug],
  );
}

/** Run put_page with the pack active. Returns the op result. */
async function putPage(
  slug: string,
  content: string,
  opts: { sourceId?: string } = {},
): Promise<Record<string, unknown>> {
  return await withEnv({ GBRAIN_SCHEMA_PACK: 'fmlinks-pack' }, async () => {
    return (await operationsByName.put_page!.handler(
      ctxOf(opts),
      { slug, content },
    )) as Record<string, unknown>;
  });
}

// ── Unit: manifest → rules lowering ─────────────────────────────────────

describe('packFrontmatterLinkRules', () => {
  it('returns [] for a pack that declares no frontmatter_links', () => {
    expect(packFrontmatterLinkRules({
      frontmatter_links: [],
      link_types: [],
      page_types: [],
    })).toEqual([]);
  });

  it('flattens one rule per field and keeps manifest order', () => {
    const rules = packFrontmatterLinkRules({
      frontmatter_links: [{ page_type: 'project', fields: ['domains', 'areas'], link_type: 'about' }],
      link_types: [],
      page_types: [],
    });
    expect(rules.map(r => r.field)).toEqual(['domains', 'areas']);
    expect(rules.every(r => r.pageType === 'project' && r.linkType === 'about')).toBe(true);
  });

  it('derives dirHints from the target type path_prefixes, then the field name', () => {
    const rules = packFrontmatterLinkRules({
      frontmatter_links: [{ page_type: 'project', fields: ['squad'], link_type: 'staffed_by' }],
      link_types: [{ name: 'staffed_by', inference: { target_type: 'crew' } }],
      page_types: [{
        name: 'crew', primitive: 'entity', path_prefixes: ['roster/', 'contractors/'],
        aliases: [], extractable: false, expert_routing: false,
      }],
    } as never);
    // Trailing slashes stripped — SlugResolver joins as `${hint}/${value}`.
    expect(rules[0]!.dirHints).toEqual(['roster', 'contractors', 'squad']);
  });

  it('falls back to the field name alone when no target_type is declared', () => {
    const rules = packFrontmatterLinkRules({
      frontmatter_links: [{ page_type: 'project', fields: ['domains'], link_type: 'about' }],
      link_types: [{ name: 'about' }],
      page_types: [],
    } as never);
    expect(rules[0]!.dirHints).toEqual(['domains']);
  });

  it('dedupes when the target prefix already equals the field name', () => {
    const rules = packFrontmatterLinkRules({
      frontmatter_links: [{ page_type: 'project', fields: ['domains'], link_type: 'about' }],
      link_types: [{ name: 'about', inference: { target_type: 'topic' } }],
      page_types: [{
        name: 'topic', primitive: 'concept', path_prefixes: ['domains/'],
        aliases: [], extractable: false, expert_routing: false,
      }],
    } as never);
    expect(rules[0]!.dirHints).toEqual(['domains']);
  });
});

// ── Unit: extractor honors pack rules ───────────────────────────────────

describe('extractFrontmatterLinks — pack rules', () => {
  /** Resolver that only accepts exact `<hint>/<value>` hits from a slug set. */
  function setResolver(slugs: string[]): SlugResolver {
    const set = new Set(slugs);
    return {
      async resolve(name: string, dirHint?: string | string[]): Promise<string | null> {
        const trimmed = name.trim();
        if (set.has(trimmed)) return trimmed;
        const hints = Array.isArray(dirHint) ? dirHint : (dirHint ? [dirHint] : []);
        for (const h of hints) {
          if (set.has(`${h}/${trimmed}`)) return `${h}/${trimmed}`;
        }
        return null;
      },
    };
  }

  const rules = [{ pageType: 'project', field: 'domains', linkType: 'about', dirHints: ['domains'] }];

  it('creates NO link without pack rules (the pre-fix behavior)', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'projects/atlas', 'project' as never,
      { domains: ['alpha-topic'] },
      setResolver(['domains/alpha-topic']),
    );
    expect(candidates).toEqual([]);
  });

  it('creates the edge when the pack rule is supplied', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'projects/atlas', 'project' as never,
      { domains: ['alpha-topic'] },
      setResolver(['domains/alpha-topic']),
      false,
      rules,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.fromSlug).toBe('projects/atlas');
    expect(candidates[0]!.targetSlug).toBe('domains/alpha-topic');
    expect(candidates[0]!.linkType).toBe('about');
    expect(candidates[0]!.linkSource).toBe('frontmatter');
    expect(candidates[0]!.originField).toBe('domains');
  });

  it('accepts a scalar value as well as a list', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'projects/atlas', 'project' as never,
      { domains: 'alpha-topic' },
      setResolver(['domains/alpha-topic']),
      false,
      rules,
    );
    expect(candidates.map(c => c.targetSlug)).toEqual(['domains/alpha-topic']);
  });

  it('resolves a fully-qualified slug value directly', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'projects/atlas', 'project' as never,
      { domains: ['domains/alpha-topic'] },
      setResolver(['domains/alpha-topic']),
      false,
      rules,
    );
    expect(candidates.map(c => c.targetSlug)).toEqual(['domains/alpha-topic']);
  });

  it('skips (and reports) values that resolve to no page — never fabricates an edge', async () => {
    const { candidates, unresolved } = await extractFrontmatterLinks(
      'projects/atlas', 'project' as never,
      { domains: ['alpha-topic', 'ghost-topic'] },
      setResolver(['domains/alpha-topic']),
      false,
      rules,
    );
    expect(candidates.map(c => c.targetSlug)).toEqual(['domains/alpha-topic']);
    expect(unresolved).toEqual([{ field: 'domains', name: 'ghost-topic' }]);
  });

  it('ignores rules whose page_type does not match the page', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'notes/atlas', 'note' as never,
      { domains: ['alpha-topic'] },
      setResolver(['domains/alpha-topic']),
      false,
      rules,
    );
    expect(candidates).toEqual([]);
  });

  it('does NOT let a pack rule override a built-in field mapping', async () => {
    // `attendees` on a `meeting` is a built-in INCOMING edge (attendee →
    // meeting). A pack rule cannot express direction, so it must not
    // reinterpret the field as outgoing.
    const { candidates } = await extractFrontmatterLinks(
      'meetings/kickoff', 'meeting' as never,
      { attendees: ['ada'] },
      setResolver(['people/ada']),
      false,
      [{ pageType: 'meeting', field: 'attendees', linkType: 'about', dirHints: ['attendees'] }],
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.linkType).toBe('attended');
    expect(candidates[0]!.fromSlug).toBe('people/ada');      // incoming preserved
    expect(candidates[0]!.targetSlug).toBe('meetings/kickoff');
  });
});

// ── End-to-end: put_page against PGLite ─────────────────────────────────

describe('put_page — pack frontmatter_links end to end', () => {
  it('creates the declared edge for a bare frontmatter value', async () => {
    seedPack();
    await seedPage('domains/alpha-topic', { type: 'topic', title: 'Alpha Topic' });

    await putPage('projects/atlas', `---\ntype: project\ndomains: [alpha-topic]\n---\n\nBody.\n`);

    const links = await engine.getLinks('projects/atlas');
    expect(links).toHaveLength(1);
    expect(links[0]!.to_slug).toBe('domains/alpha-topic');
    expect(links[0]!.link_type).toBe('about');
    expect(links[0]!.link_source).toBe('frontmatter');
    expect(links[0]!.origin_field).toBe('domains');
  });

  it('handles scalar and multi-value lists', async () => {
    seedPack();
    await seedPage('domains/alpha-topic', { type: 'topic' });
    await seedPage('domains/beta-topic', { type: 'topic' });

    await putPage('projects/atlas', `---\ntype: project\ndomains:\n  - alpha-topic\n  - beta-topic\n---\n\nBody.\n`);
    await putPage('projects/borealis', `---\ntype: project\ndomains: beta-topic\n---\n\nBody.\n`);

    const atlas = await engine.getLinks('projects/atlas');
    expect(atlas.map(l => l.to_slug).sort()).toEqual(['domains/alpha-topic', 'domains/beta-topic']);
    const borealis = await engine.getLinks('projects/borealis');
    expect(borealis.map(l => l.to_slug)).toEqual(['domains/beta-topic']);
  });

  it('resolves through the declared target type path_prefixes, not just the field name', async () => {
    // `squad:` targets `crew` pages, whose path_prefix is `roster/` — a
    // folder that does NOT share the field's name. Only the target_type
    // hint can reach it.
    seedPack();
    await seedPage('roster/ada', { type: 'crew' });

    await putPage('projects/atlas', `---\ntype: project\nsquad: [ada]\n---\n\nBody.\n`);

    const links = await engine.getLinks('projects/atlas');
    expect(links).toHaveLength(1);
    expect(links[0]!.to_slug).toBe('roster/ada');
    expect(links[0]!.link_type).toBe('staffed_by');
  });

  it('creates no edge when the value names no existing page', async () => {
    seedPack();
    await putPage('projects/atlas', `---\ntype: project\ndomains: [ghost-topic]\n---\n\nBody.\n`);
    expect(await engine.getLinks('projects/atlas')).toEqual([]);
  });

  it('scopes resolution to the writing source — no cross-source edge', async () => {
    seedPack();
    await ensureSource('src-a');
    await ensureSource('src-b');
    // Target exists ONLY in src-b; the project page is written to src-a.
    await seedPage('domains/alpha-topic', { type: 'topic', sourceId: 'src-b' });

    await putPage(
      'projects/atlas',
      `---\ntype: project\ndomains: [alpha-topic]\n---\n\nBody.\n`,
      { sourceId: 'src-a' },
    );

    expect(await engine.getLinks('projects/atlas', { sourceId: 'src-a' })).toEqual([]);
  });

  it('creates a same-source edge with both endpoints scoped to that source', async () => {
    seedPack();
    await ensureSource('src-a');
    await ensureSource('src-b');
    // Same slug in BOTH sources — the edge must land inside src-a.
    await seedPage('domains/alpha-topic', { type: 'topic', sourceId: 'src-a' });
    await seedPage('domains/alpha-topic', { type: 'topic', sourceId: 'src-b' });

    await putPage(
      'projects/atlas',
      `---\ntype: project\ndomains: [alpha-topic]\n---\n\nBody.\n`,
      { sourceId: 'src-a' },
    );

    const links = await engine.getLinks('projects/atlas', { sourceId: 'src-a' });
    expect(links).toHaveLength(1);
    expect(links[0]!.to_slug).toBe('domains/alpha-topic');
    expect(links[0]!.from_source_id).toBe('src-a');
    expect(links[0]!.to_source_id).toBe('src-a');
  });

  it('re-running put_page is idempotent (reconcile, not duplicate)', async () => {
    seedPack();
    await seedPage('domains/alpha-topic', { type: 'topic' });
    const content = `---\ntype: project\ndomains: [alpha-topic]\n---\n\nBody.\n`;

    await putPage('projects/atlas', content);
    await putPage('projects/atlas', content + '\nMore body to change the hash.\n');

    const links = await engine.getLinks('projects/atlas');
    expect(links).toHaveLength(1);
  });

  it('removes the edge when the field is dropped from frontmatter', async () => {
    seedPack();
    await seedPage('domains/alpha-topic', { type: 'topic' });

    await putPage('projects/atlas', `---\ntype: project\ndomains: [alpha-topic]\n---\n\nBody.\n`);
    expect(await engine.getLinks('projects/atlas')).toHaveLength(1);

    await putPage('projects/atlas', `---\ntype: project\n---\n\nBody.\n`);
    expect(await engine.getLinks('projects/atlas')).toEqual([]);
  });
});

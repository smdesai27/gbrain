// Pack-declared `frontmatter_links` → link-extraction rules.
//
// THE GAP THIS CLOSES. `SchemaPackManifestSchema` has accepted
// `frontmatter_links: [{page_type, fields[], link_type}]` since v0.38.
// `merge.ts` inherits the field down the extends chain, `lint-rules.ts`
// validates that each rule's `link_type` and `page_type` are declared
// (`frontmatter_links_undeclared_link_type` /
// `frontmatter_links_undeclared_page_type`), and `schema_graph` renders
// the rules as edges. But the ONE extractor that actually turns a
// frontmatter field into a graph edge — `extractFrontmatterLinks` in
// `src/core/link-extraction.ts` — walks the hardcoded `FRONTMATTER_LINK_MAP`
// and never sees the pack. A pack author writes a rule, `gbrain schema
// validate` and `gbrain schema lint` both pass, and ZERO links get created.
//
// (The v0.38 T7b helper `frontmatterLinkTypeFromPack` in `link-inference.ts`
// is the field→verb half of this, and it has no production caller either —
// only tests and the barrel re-export. It answers "which verb?" but nothing
// ever asked it, and it carries no slug-resolution hints, so it can't drive
// the extractor on its own.)
//
// This module is the missing translation layer: it lowers manifest rules
// into the same shape the built-in map already speaks, so the extractor
// gains one more SOURCE of rules rather than a second code path.
//
// ── Slug-resolution hints ──────────────────────────────────────────────
// `FrontmatterLinkSchema` carries no directory hint, but frontmatter
// commonly holds a bare value (`artificial-intelligence`) while the target
// page lives at `domains/artificial-intelligence`. `SlugResolver.resolve`
// needs a hint to find it. Two hint sources, in order:
//
//   1. The `path_prefixes` of the page type named by
//      `link_types[name == rule.link_type].inference.target_type`. This is
//      the EXPLICIT, recommended path: a pack author who declares the
//      target type gets exact resolution into that type's folders.
//   2. The field name itself. The overwhelmingly common vault convention
//      is a plural field naming the folder that holds its targets
//      (`domains: [x]` → `domains/x`). This is the ZERO-CONFIG fallback so
//      the feature works for a pack that only declares the three required
//      manifest fields.
//
// Both hints feed `SlugResolver.resolve`'s step 2, which is an EXACT
// `getPage` on `<hint>/<slugified-value>` — a hint that names no real
// folder simply produces no page and costs one miss. Emitting a non-empty
// hint list also keeps the resolver's step-3 fuzzy match DIRECTORY-SCOPED;
// with an empty hint list that step degrades to a fuzzy sweep over the
// whole pages table, which is exactly how a pack rule would fabricate an
// edge to an unrelated page. Unresolvable values are reported through the
// extractor's existing `unresolved` channel, never fabricated.

import type { SchemaPackManifest } from './manifest-v1.ts';

/**
 * One lowered pack rule, flattened to a single field (the manifest packs
 * several fields into one entry; the extractor iterates per field, and the
 * field name is itself a resolution hint, so one-rule-per-field is the
 * shape that carries the hints correctly).
 */
export interface PackFrontmatterRule {
  /** Page type the rule applies to. */
  pageType: string;
  /** The single frontmatter field this rule reads. */
  field: string;
  /** Edge `link_type` to emit. */
  linkType: string;
  /** Ordered, deduped directory hints for slug resolution. Never empty. */
  dirHints: string[];
}

type PackManifestView = Pick<SchemaPackManifest, 'frontmatter_links' | 'link_types' | 'page_types'>;

/** Strip trailing slashes — `path_prefixes` are authored as `domains/`,
 *  while `SlugResolver` joins hints as `${hint}/${value}`. */
function normalizeHint(prefix: string): string {
  return prefix.replace(/\/+$/, '').trim();
}

/**
 * Lower a pack manifest's `frontmatter_links` into extractor rules.
 *
 * Pure + deterministic: no disk, no engine, manifest order preserved.
 * Returns `[]` for a manifest that declares no rules, so callers can pass
 * the result unconditionally.
 */
export function packFrontmatterLinkRules(manifest: PackManifestView): PackFrontmatterRule[] {
  const rules: PackFrontmatterRule[] = [];
  for (const fl of manifest.frontmatter_links) {
    // Hint source 1: path_prefixes of the declared target type.
    const targetType = manifest.link_types.find((lt) => lt.name === fl.link_type)?.inference?.target_type;
    const typeHints: string[] = [];
    if (targetType) {
      const pt = manifest.page_types.find((t) => t.name === targetType);
      for (const prefix of pt?.path_prefixes ?? []) {
        const h = normalizeHint(prefix);
        if (h) typeHints.push(h);
      }
    }
    for (const field of fl.fields) {
      if (!field) continue;
      // Hint source 2: the field name as a folder. Deduped against the
      // type hints so a pack whose target type is already `domains/`
      // doesn't probe the same path twice.
      const dirHints = [...new Set([...typeHints, field])].filter((h) => h.length > 0);
      if (dirHints.length === 0) continue;
      rules.push({
        pageType: fl.page_type,
        field,
        linkType: fl.link_type,
        dirHints,
      });
    }
  }
  return rules;
}

// Public read-only research-log index — powers the research stats and "build
// log" on benhowbrook.xyz.
//
// Exposes ONLY: entry date, kind, title, slug, a one-sentence verdict, and the
// "in plain terms" summary for entries that have one. The full question /
// method / result / consequence text stays on the HTML pages. Read-only; no
// auth data, config or trading state is returned.
//
// CORS: https://benhowbrook.xyz only.

import { Router } from "express";
import type { Logger, ResearchEntry } from "../logger.js";

const ALLOWED_ORIGIN = "https://benhowbrook.xyz";
const CACHE_TTL_MS = 30_000;
const VERDICT_MAX = 160;

export interface PublicResearchEntry {
  date:       string;
  kind:       "log" | "essay";
  title:      string;
  slug:       string;
  verdict:    string | null;
  plainTerms: string | null;
}

export interface PublicResearchBody {
  updated: string;
  count:   number;
  latest:  { date: string; title: string; slug: string } | null;
  entries: PublicResearchEntry[];
}

/** First sentence of a free-text verdict, capped at VERDICT_MAX characters. */
export function shortVerdict(verdict: string | null | undefined): string | null {
  const v = (verdict ?? "").replace(/\s+/g, " ").trim();
  if (!v) return null;
  const m = v.match(/^.*?[.!?](?=\s|$)/);
  const first = (m ? m[0] : v).trim();
  return first.length > VERDICT_MAX ? first.slice(0, VERDICT_MAX - 1).trimEnd() + "…" : first;
}

/** Pure mapping from DB rows (newest first) to the public body. */
export function buildPublicResearchBody(rows: ResearchEntry[], now = new Date()): PublicResearchBody {
  const entries: PublicResearchEntry[] = rows.map((r) => ({
    date:       r.entry_date,
    kind:       r.kind,
    title:      r.title,
    slug:       r.slug,
    verdict:    shortVerdict(r.verdict),
    plainTerms: r.in_plain_terms?.trim() ? r.in_plain_terms.trim() : null,
  }));
  const first = entries[0];
  return {
    updated: now.toISOString(),
    count:   entries.length,
    latest:  first ? { date: first.date, title: first.title, slug: first.slug } : null,
    entries,
  };
}

export function createPublicResearchRouter(logger: Pick<Logger, "getResearchTimeline">): Router {
  const router = Router();
  let cache: { body: PublicResearchBody | null; at: number } = { body: null, at: 0 };

  router.get("/api/public/research", (req, res) => {
    // Allow header only for the one permitted origin; any other origin gets none.
    if (req.get("origin") === ALLOWED_ORIGIN) res.set("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    res.set("Vary", "Origin");
    res.set("Cache-Control", "public, max-age=60");
    try {
      if (!cache.body || Date.now() - cache.at >= CACHE_TTL_MS) {
        cache = { body: buildPublicResearchBody(logger.getResearchTimeline()), at: Date.now() };
      }
      res.json(cache.body);
    } catch (err) {
      console.warn("[public-research] failed:", err instanceof Error ? err.message : err);
      res.status(503).json({ error: "Research data unavailable" });
    }
  });

  return router;
}

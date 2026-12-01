// scripts/seed-research-log.ts
// Idempotent seeder: reads RESEARCH-LOG-SEED.md, parses entries, inserts any
// that don't already exist (keyed on slug — existing slugs are skipped).
//
// RESEARCH-LOG-SEED.md format:
//   Each entry is separated by a line of "---" (after the first entry).
//   Every entry starts with a YAML frontmatter block:
//     ---
//     slug: my-slug
//     kind: log | essay
//     title: Entry title
//     entry_date: 2026-08-15
//     question: What was asked          # log only
//     method: How it was done           # log only
//     result: What was found            # log only
//     verdict: passed | failed | inconclusive | superseded
//     consequence: What changes         # log only
//     tags: funding,backtest            # optional
//     supersedes_id: 3                  # optional
//     ---
//     Body text here (essays: full markdown; logs: ignored unless "body:" present)
//
// Usage:
//   npx tsx scripts/seed-research-log.ts
//   DB_PATH=/path/to/bot.db npx tsx scripts/seed-research-log.ts
//   SEED_FILE=/path/to/RESEARCH-LOG-SEED.md npx tsx scripts/seed-research-log.ts

import Database from "better-sqlite3";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";

const DB_PATH   = process.env["DB_PATH"]   ?? resolve(process.cwd(), "data/bot.db");
const SEED_FILE = process.env["SEED_FILE"] ?? resolve(process.cwd(), "RESEARCH-LOG-SEED.md");

if (!existsSync(SEED_FILE)) {
  console.error(`[seed] RESEARCH-LOG-SEED.md not found at ${SEED_FILE}`);
  console.error(`[seed] Create the file and re-run. Exiting.`);
  process.exit(0);
}

if (!existsSync(DB_PATH)) {
  console.error(`[seed] Database not found at ${DB_PATH}`);
  process.exit(1);
}

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

// Ensure table exists (migration 016 creates it; apply it inline as a safety net)
db.exec(`
  CREATE TABLE IF NOT EXISTS research_entries (
    id             INTEGER PRIMARY KEY,
    entry_date     TEXT    NOT NULL,
    created_at     INTEGER NOT NULL,
    kind           TEXT    NOT NULL,
    title          TEXT    NOT NULL,
    slug           TEXT    NOT NULL UNIQUE,
    question       TEXT,
    method         TEXT,
    result         TEXT,
    verdict        TEXT,
    consequence    TEXT,
    body           TEXT,
    supersedes_id  INTEGER REFERENCES research_entries(id),
    tags           TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_re_date ON research_entries (entry_date DESC);
  CREATE INDEX IF NOT EXISTS idx_re_kind ON research_entries (kind);
`);

const stmtInsert = db.prepare(`
  INSERT OR IGNORE INTO research_entries
    (entry_date, created_at, kind, title, slug, question, method, result,
     verdict, consequence, body, supersedes_id, tags)
  VALUES
    (@entry_date, @created_at, @kind, @title, @slug, @question, @method, @result,
     @verdict, @consequence, @body, @supersedes_id, @tags)
`);

const stmtExists = db.prepare(
  `SELECT id FROM research_entries WHERE slug = ?`
);

// ── Parser ────────────────────────────────────────────────────────────────────

interface ParsedEntry {
  slug:          string;
  kind:          "log" | "essay";
  title:         string;
  entry_date:    string;
  question?:     string;
  method?:       string;
  result?:       string;
  verdict?:      string;
  consequence?:  string;
  body?:         string;
  tags?:         string;
  supersedes_id?: number;
}

function parseSeedFile(content: string): ParsedEntry[] {
  // Split on "---" lines that appear between entries (not inside frontmatter)
  // Strategy: find all frontmatter blocks and extract each entry.
  const entries: ParsedEntry[] = [];
  const lines = content.split("\n");
  let i = 0;

  while (i < lines.length) {
    // Skip blank lines between entries
    while (i < lines.length && lines[i]!.trim() === "") i++;
    if (i >= lines.length) break;

    // Expect "---" to open frontmatter
    if (lines[i]!.trim() !== "---") {
      // Could be a leading "---" separator between entries — skip
      if (lines[i]!.trim() === "---") { i++; continue; }
      // Otherwise skip non-frontmatter lines
      i++;
      continue;
    }
    i++; // consume opening ---

    // Read YAML fields until closing ---
    const fm: Record<string, string> = {};
    while (i < lines.length && lines[i]!.trim() !== "---") {
      const line = lines[i]!;
      const colon = line.indexOf(":");
      if (colon > 0) {
        const key = line.slice(0, colon).trim();
        const val = line.slice(colon + 1).trim();
        // Strip inline # comments
        fm[key] = val.replace(/\s+#.*$/, "").trim();
      }
      i++;
    }
    if (i < lines.length) i++; // consume closing ---

    // Collect body text until next "---" that opens a new entry's frontmatter,
    // OR end of file. We detect a new entry as a "---" on its own line followed
    // by a valid frontmatter block (we just collect until a bare "---").
    const bodyLines: string[] = [];
    while (i < lines.length) {
      if (lines[i]!.trim() === "---") {
        // Peek ahead: if the next non-blank line after this "---" contains "slug:",
        // it's a new entry — stop here.
        let j = i + 1;
        while (j < lines.length && lines[j]!.trim() === "") j++;
        const looksLikeNewEntry = j < lines.length &&
          (lines[j]!.includes("slug:") || lines[j]!.includes("kind:") || lines[j]!.includes("title:"));
        if (looksLikeNewEntry) break;
        // Otherwise it's just a "---" inside the body
        bodyLines.push(lines[i]!);
        i++;
      } else {
        bodyLines.push(lines[i]!);
        i++;
      }
    }

    if (!fm["slug"] || !fm["kind"] || !fm["title"] || !fm["entry_date"]) {
      console.warn(`[seed] Skipping incomplete entry (missing slug/kind/title/entry_date):`, fm);
      continue;
    }

    const kind: "log" | "essay" = fm["kind"] === "essay" ? "essay" : "log";
    const body = bodyLines.join("\n").trim();

    entries.push({
      slug:         fm["slug"]!,
      kind,
      title:        fm["title"]!,
      entry_date:   fm["entry_date"]!,
      question:     fm["question"]   || undefined,
      method:       fm["method"]     || undefined,
      result:       fm["result"]     || undefined,
      verdict:      fm["verdict"]    || undefined,
      consequence:  fm["consequence"] || undefined,
      body:         body             || undefined,
      tags:         fm["tags"]       || undefined,
      supersedes_id: fm["supersedes_id"] ? parseInt(fm["supersedes_id"]!, 10) : undefined,
    });
  }

  return entries;
}

// ── Main ──────────────────────────────────────────────────────────────────────

const content  = readFileSync(SEED_FILE, "utf-8");
const entries  = parseSeedFile(content);
const now      = Date.now();

console.log(`[seed] Parsed ${entries.length} entries from ${SEED_FILE}`);

let inserted = 0;
let skipped  = 0;

for (const e of entries) {
  const existing = stmtExists.get(e.slug);
  if (existing) {
    console.log(`  skip  ${e.slug} (already exists)`);
    skipped++;
    continue;
  }

  stmtInsert.run({
    entry_date:    e.entry_date,
    created_at:    now,
    kind:          e.kind,
    title:         e.title,
    slug:          e.slug,
    question:      e.question      ?? null,
    method:        e.method        ?? null,
    result:        e.result        ?? null,
    verdict:       e.verdict       ?? null,
    consequence:   e.consequence   ?? null,
    body:          e.body          ?? null,
    supersedes_id: e.supersedes_id ?? null,
    tags:          e.tags          ?? null,
  });
  console.log(`  insert ${e.slug}  [${e.kind}]  ${e.entry_date}  "${e.title}"`);
  inserted++;
}

console.log(`\n[seed] Done: ${inserted} inserted, ${skipped} skipped (already existed)`);
db.close();

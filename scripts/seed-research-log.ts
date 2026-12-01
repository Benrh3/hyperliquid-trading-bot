// scripts/seed-research-log.ts
// Idempotent seeder: reads RESEARCH-LOG-SEED.md, parses entries, inserts any
// that don't already exist (keyed on slug — existing slugs are skipped).
//
// See scripts/seed-research-log-parser.ts for the expected file format.
//
// Usage:
//   npx tsx scripts/seed-research-log.ts
//   DB_PATH=/path/to/bot.db npx tsx scripts/seed-research-log.ts
//   SEED_FILE=/path/to/RESEARCH-LOG-SEED.md npx tsx scripts/seed-research-log.ts

import Database from "better-sqlite3";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { parseSeedFile } from "../src/research-seed-parser.js";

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

const content = readFileSync(SEED_FILE, "utf-8");
const entries = parseSeedFile(content);

console.log(`[seed] Parsed ${entries.length} entries from ${SEED_FILE}`);

// A non-empty file that produced zero entries almost certainly means the
// parser and the file format disagree. Exit non-zero so the caller notices.
if (entries.length === 0 && content.trim().length > 0) {
  console.error(`[seed] ERROR: file is non-empty (${content.trim().length} chars) but 0 entries parsed.`);
  console.error(`[seed] Expected format: ## YYYY-MM-DD — Title headings with **Field.** paragraphs.`);
  console.error(`[seed] See scripts/seed-research-log-parser.ts for the full spec.`);
  process.exit(1);
}

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

// Ensure table exists (migrations 016+017 create it; apply inline as a safety net for fresh databases)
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
    in_plain_terms TEXT,
    consequence    TEXT,
    body           TEXT,
    supersedes_id  INTEGER REFERENCES research_entries(id),
    tags           TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_re_date ON research_entries (entry_date DESC);
  CREATE INDEX IF NOT EXISTS idx_re_kind ON research_entries (kind);
`);
// Apply 017 column addition for databases that only have the 016 schema
try { db.exec("ALTER TABLE research_entries ADD COLUMN in_plain_terms TEXT;"); }
catch { /* duplicate column — already applied */ }

const stmtInsert = db.prepare(`
  INSERT OR IGNORE INTO research_entries
    (entry_date, created_at, kind, title, slug, question, method, result,
     verdict, in_plain_terms, consequence, body, supersedes_id, tags)
  VALUES
    (@entry_date, @created_at, @kind, @title, @slug, @question, @method, @result,
     @verdict, @in_plain_terms, @consequence, @body, @supersedes_id, @tags)
`);

const stmtExists = db.prepare(
  `SELECT id FROM research_entries WHERE slug = ?`
);

const now = Date.now();
let inserted = 0;
let skipped  = 0;

for (const e of entries) {
  const existing = stmtExists.get(e.slug);
  if (existing) {
    console.log(`  skip   ${e.slug}`);
    skipped++;
    continue;
  }

  stmtInsert.run({
    entry_date:    e.entry_date,
    created_at:    now,
    kind:          e.kind,
    title:         e.title,
    slug:          e.slug,
    question:       e.question       ?? null,
    method:         e.method         ?? null,
    result:         e.result         ?? null,
    verdict:        e.verdict        ?? null,
    in_plain_terms: e.in_plain_terms ?? null,
    consequence:    e.consequence    ?? null,
    body:          e.body          ?? null,
    supersedes_id: e.supersedes_id ?? null,
    tags:          e.tags          ?? null,
  });
  console.log(`  insert ${e.slug}  [${e.kind}]  ${e.entry_date}  "${e.title}"`);
  inserted++;
}

console.log(`\n[seed] Done: ${inserted} inserted, ${skipped} skipped (already existed)`);
db.close();

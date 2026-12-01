// scripts/seed-research-log-parser.ts
// Pure parser for RESEARCH-LOG-SEED.md. No I/O, no DB — importable by tests.
//
// File format expected:
//
//   ## YYYY-MM-DD — Entry title        (or ~YYYY-MM for approximate month)
//
//   **Question.** What was asked.
//
//   **Method.** How it was investigated.
//
//   **Result.** What was found.
//
//   **Verdict.** passed | failed | inconclusive | superseded — or prose.
//
//   **Consequence.** What changes as a result.
//
//   ---
//
//   ## YYYY-MM-DD — Next entry title
//   ...
//
// Rules:
//   - Entries are separated by bare `---` lines.
//   - A block without a `## DATE — Title` heading is silently skipped
//     (preamble, trailing notes, etc.).
//   - Approximate dates (`~2026-07`) are normalised to `2026-07-01`.
//   - Slug is auto-derived from date + title (lowercase, hyphens).
//   - All entries are kind="log". Essay support can be added later.
//   - Tags are not in this format; they default to null.

export interface ParsedEntry {
  slug:            string;
  kind:            "log" | "essay";
  title:           string;
  entry_date:      string;
  question?:       string;
  method?:         string;
  result?:         string;
  verdict?:        string;
  in_plain_terms?: string;
  consequence?:    string;
  body?:           string;
  tags?:           string;
  supersedes_id?:  number;
}

// Extract the value of a **FieldName.** paragraph from a block.
// Returns text from after the label to before the next **Label.** or end of block.
// Collapses internal whitespace to single spaces.
export function extractField(block: string, name: string): string | null {
  const startRe = new RegExp(`\\*\\*${name}\\.\\*\\*\\s*`, "i");
  const startMatch = startRe.exec(block);
  if (!startMatch) return null;

  const after = block.slice(startMatch.index + startMatch[0].length);
  // Stop at the next **Label.** marker (must be at start of a line).
  // Pattern allows multi-word labels like **In plain terms.** — [A-Za-z ]+ with
  // a word-char anchor at the end prevents a trailing space before the dot.
  const nextField = /\n\*\*(?:[A-Za-z]+ )*[A-Za-z]+\.\*\*/.exec(after);
  const raw = nextField ? after.slice(0, nextField.index) : after;
  return raw.replace(/\s+/g, " ").trim() || null;
}

// Derive a URL-safe slug from a raw date string and title.
export function toSlug(rawDate: string, title: string): string {
  const datePart = rawDate.replace(/[^0-9-]/g, "").slice(0, 10);
  const titlePart = title
    .toLowerCase()
    .replace(/'/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 55);
  return `${datePart}-${titlePart}`.replace(/-+/g, "-");
}

// Normalise a raw date to ISO format suitable for the entry_date column.
function normaliseDate(raw: string): string {
  // Strip leading ~ (approximate marker)
  const d = raw.replace(/^~/, "").trim();
  // Year-month only ("2026-07") → first of month
  if (/^\d{4}-\d{2}$/.test(d)) return `${d}-01`;
  return d;
}

export function parseSeedFile(content: string): ParsedEntry[] {
  const entries: ParsedEntry[] = [];
  const normalised = content.replace(/\r\n/g, "\n");

  // Split into blocks on bare --- separator lines
  const blocks: string[] = [];
  let current: string[] = [];
  for (const line of normalised.split("\n")) {
    if (/^---\s*$/.test(line)) {
      blocks.push(current.join("\n"));
      current = [];
    } else {
      current.push(line);
    }
  }
  blocks.push(current.join("\n"));

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;

    // Match: ## DATE — Title
    // Accepts em dash (U+2014), en dash (U+2013), or regular hyphens as separator.
    const headingMatch = /^##\s+(~?\d{4}(?:-\d{2}(?:-\d{2})?)?)\s+[–—-]+\s+(.+)$/m
      .exec(trimmed);
    if (!headingMatch) continue; // preamble, trailing notes, etc.

    const rawDate = headingMatch[1]!.trim();
    const title   = headingMatch[2]!.trim();

    entries.push({
      slug:        toSlug(rawDate.replace(/^~/, ""), title),
      kind:        "log",
      title,
      entry_date:  normaliseDate(rawDate),
      question:       extractField(trimmed, "Question")       ?? undefined,
      method:         extractField(trimmed, "Method")         ?? undefined,
      result:         extractField(trimmed, "Result")         ?? undefined,
      verdict:        extractField(trimmed, "Verdict")        ?? undefined,
      in_plain_terms: extractField(trimmed, "In plain terms") ?? undefined,
      consequence:    extractField(trimmed, "Consequence")    ?? undefined,
    });
  }

  return entries;
}

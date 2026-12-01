import { describe, it, expect } from "vitest";
import { parseSeedFile, extractField, toSlug } from "../research-seed-parser.js";

// ── Fixture: two entries in the actual RESEARCH-LOG-SEED.md format ────────────
// Changing this fixture means changing the documented file format — update the
// parser and the format docs in seed-research-log-parser.ts at the same time.
const FIXTURE = `
## 2026-06-28 — Walk-forward audit

**Question.** Did the walk-forward implementation produce valid out-of-sample results?

**Method.** Direct audit of segment construction, Sharpe computation and route authentication.

**Result.** Three defects found: segments shorter than warmup, Sharpe denominator guard too loose, route admin-gated.

**Verdict.** The mechanism was sound; the boundary conditions were not.

**Consequence.** 250 warmup bars prepended to each segment. Guard tightened to std > 1e-10.

---

## ~2026-07 — Funding is a mass point

**Question.** How should an entry threshold on funding rate be constructed?

**Method.** Distribution analysis of HYPE funding over the available history.

**Result.** Funding sits at exactly 1.25e-5/hr in the large majority of hours. Percentile-based entries are meaningless.

**Verdict.** Deviation from the protocol default is the correct signal construction, not rank within a distribution.

**Consequence.** FundingExtreme built on absolute multiples of the default rate.
`.trim();

describe("parseSeedFile", () => {
  it("parses two entries from the fixture", () => {
    const entries = parseSeedFile(FIXTURE);
    expect(entries).toHaveLength(2);
  });

  it("extracts title and kind from the first entry", () => {
    const [e] = parseSeedFile(FIXTURE);
    expect(e!.title).toBe("Walk-forward audit");
    expect(e!.kind).toBe("log");
  });

  it("extracts exact entry_date from the first entry", () => {
    const [e] = parseSeedFile(FIXTURE);
    expect(e!.entry_date).toBe("2026-06-28");
  });

  it("derives slug from date + title for the first entry", () => {
    const [e] = parseSeedFile(FIXTURE);
    expect(e!.slug).toBe("2026-06-28-walk-forward-audit");
  });

  it("extracts all five structured fields from the first entry", () => {
    const [e] = parseSeedFile(FIXTURE);
    expect(e!.question).toContain("valid out-of-sample results");
    expect(e!.method).toContain("Direct audit");
    expect(e!.result).toContain("Three defects found");
    expect(e!.verdict).toContain("boundary conditions");
    expect(e!.consequence).toContain("250 warmup bars");
  });

  it("normalises approximate date ~2026-07 to 2026-07-01", () => {
    const [, e] = parseSeedFile(FIXTURE);
    expect(e!.entry_date).toBe("2026-07-01");
  });

  it("derives slug using normalised date for approximate-date entry", () => {
    const [, e] = parseSeedFile(FIXTURE);
    expect(e!.slug).toMatch(/^2026-07-/);
    expect(e!.slug).toContain("funding-is-a-mass-point");
  });

  it("returns empty array for empty input", () => {
    expect(parseSeedFile("")).toHaveLength(0);
  });

  it("returns empty array for content with no ## DATE — Title headings", () => {
    const noEntries = `
# Preamble

Some introductory text.

---

## Open at time of writing

- Bullet one
- Bullet two
    `.trim();
    expect(parseSeedFile(noEntries)).toHaveLength(0);
  });

  it("skips blocks without date headings (preamble, trailing notes)", () => {
    const withPreamble = `# Research Log — seed entries

Preamble text that should be ignored.

---

## 2026-09-23 — Settled funding timestamp convention

**Question.** Does hour_ts label the settlement event or the accrual window start?

**Method.** Correlated settled[H] against predicted polls in two arms.

**Result.** Current-hour arm had higher correlation.

**Verdict.** hour_ts labels the start of the accrual window.

**Consequence.** SETTLED_OFFSET_MS set to HOUR_MS.

---

## Open at time of writing

- Item one
- Item two`;

    const entries = parseSeedFile(withPreamble);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.slug).toContain("settled-funding-timestamp-convention");
  });

  it("handles Windows line endings", () => {
    const crlf = FIXTURE.replace(/\n/g, "\r\n");
    expect(parseSeedFile(crlf)).toHaveLength(2);
  });

  it("collapses multi-line field values into single-line text", () => {
    const multiline = `## 2026-08-20 — Rollup timestamp lookahead

**Question.** Did the backtest see data from the future?

**Method.** Traced ts_hour semantics from the rollup writer
through getMetricTimeSeries and attachSignals.

**Result.** ts_hour floors to the start of the bucket it averages,
so a row stamped 14:00 contains samples collected through 14:59.

**Verdict.** Every FundingExtreme result produced before this date was
contaminated.

**Consequence.** capturedAt changed to ts_hour + HOUR_MS.`;

    const [e] = parseSeedFile(multiline);
    expect(e!.method).toBe("Traced ts_hour semantics from the rollup writer through getMetricTimeSeries and attachSignals.");
    expect(e!.result).toContain("ts_hour floors to the start");
    // No internal newlines
    expect(e!.result).not.toContain("\n");
    expect(e!.verdict).not.toContain("\n");
  });
});

describe("extractField", () => {
  it("extracts a single-line field value", () => {
    const block = "**Question.** What was asked?\n\n**Method.** How it was done.";
    expect(extractField(block, "Question")).toBe("What was asked?");
  });

  it("stops at the next field boundary", () => {
    const block = "**Method.** Step A.\nStep B.\n\n**Result.** Found X.";
    expect(extractField(block, "Method")).toBe("Step A. Step B.");
  });

  it("returns null when the field is absent", () => {
    expect(extractField("**Question.** Text.", "Consequence")).toBeNull();
  });

  it("is case-insensitive on the field name", () => {
    expect(extractField("**VERDICT.** passed.", "Verdict")).toBe("passed.");
  });

  it("treats a multi-word label as a field boundary — verdict must not bleed into in_plain_terms", () => {
    // This is the correctness regression guard. Before the fix, the boundary regex
    // [A-Za-z]+ only matched single-word labels, so **In plain terms.** was
    // invisible as a boundary and its text was silently folded into verdict.
    const block = [
      "**Verdict.** The mechanism was sound.",
      "",
      "**In plain terms.** Short explanation here.",
      "",
      "**Consequence.** Something changed.",
    ].join("\n");

    // Verdict must stop at **In plain terms.**, not at **Consequence.**
    expect(extractField(block, "Verdict")).toBe("The mechanism was sound.");
    // In plain terms must be independently extractable
    expect(extractField(block, "In plain terms")).toBe("Short explanation here.");
    // Consequence must still be correct
    expect(extractField(block, "Consequence")).toBe("Something changed.");
  });
});

describe("toSlug", () => {
  it("lowercases and hyphenates", () => {
    expect(toSlug("2026-06-28", "Walk-forward audit")).toBe("2026-06-28-walk-forward-audit");
  });

  it("strips apostrophes", () => {
    expect(toSlug("2026-08-17", "Hyperliquid's structural component")).toBe(
      "2026-08-17-hyperliquids-structural-component"
    );
  });

  it("handles year-month date without day", () => {
    expect(toSlug("2026-07", "Funding is a mass point")).toBe(
      "2026-07-funding-is-a-mass-point"
    );
  });
});

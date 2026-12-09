import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Server } from "http";
import {
  shortVerdict, buildPublicResearchBody, createPublicResearchRouter,
} from "../dashboard/public-research.js";
import type { ResearchEntry } from "../logger.js";

function row(over: Partial<ResearchEntry>): ResearchEntry {
  return {
    id: 1, entry_date: "2026-12-01", created_at: 0, kind: "log", title: "T", slug: "t",
    question: "SECRET-Q", method: "SECRET-M", result: "SECRET-R", verdict: "Fails. More text.",
    in_plain_terms: null, consequence: "SECRET-C", body: "SECRET-B", supersedes_id: null, tags: "a,b",
    ...over,
  };
}

describe("shortVerdict", () => {
  it("returns the first sentence", () => {
    expect(shortVerdict("Not a rounding issue. The sign is wrong.")).toBe("Not a rounding issue.");
    expect(shortVerdict("Retired.")).toBe("Retired.");
  });
  it("does not split inside numbers or on |IC| ≥ 0.10", () => {
    expect(shortVerdict("No signal is proven. The |IC| ≥ 0.10 gate")).toBe("No signal is proven.");
    expect(shortVerdict("Gate of 0.10 is unmet")).toBe("Gate of 0.10 is unmet");
  });
  it("caps long text and handles empty", () => {
    expect(shortVerdict("x".repeat(400))!.length).toBeLessThanOrEqual(160);
    expect(shortVerdict("")).toBeNull();
    expect(shortVerdict(null)).toBeNull();
  });
});

describe("buildPublicResearchBody", () => {
  it("maps rows, counts and picks the first row as latest", () => {
    const b = buildPublicResearchBody([
      row({ id: 2, entry_date: "2026-12-03", title: "New", slug: "new", in_plain_terms: "  plain  " }),
      row({ id: 1, entry_date: "2026-12-01", title: "Old", slug: "old", verdict: "Retired." }),
    ], new Date("2026-12-09T00:00:00Z"));
    expect(b.count).toBe(2);
    expect(b.latest).toEqual({ date: "2026-12-03", title: "New", slug: "new" });
    expect(b.entries[0].plainTerms).toBe("plain");
    expect(b.entries[1].plainTerms).toBeNull();
    expect(b.entries[1].verdict).toBe("Retired.");
    expect(b.updated).toBe("2026-12-09T00:00:00.000Z");
  });
  it("handles no entries", () => {
    expect(buildPublicResearchBody([])).toMatchObject({ count: 0, latest: null, entries: [] });
  });
  it("never leaks the long-form fields", () => {
    const json = JSON.stringify(buildPublicResearchBody([row({})]));
    expect(json).not.toContain("SECRET");
    expect(json).not.toContain("tags");
  });
});

describe("GET /api/public/research", () => {
  let server: Server; let base: string; let calls = 0; let fail = false;
  beforeAll(async () => {
    const app = express();
    app.use(createPublicResearchRouter({
      getResearchTimeline: () => { calls++; if (fail) throw new Error("db down"); return [row({})]; },
    }));
    await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("allows https://benhowbrook.xyz", async () => {
    const res = await fetch(`${base}/api/public/research`, { headers: { Origin: "https://benhowbrook.xyz" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://benhowbrook.xyz");
    expect(res.headers.get("vary")).toContain("Origin");
    const body = (await res.json()) as { count: number };
    expect(body.count).toBe(1);
  });
  it("sends no allow header to other origins (incl. www and no Origin)", async () => {
    for (const origin of ["https://evil.example", "https://www.benhowbrook.xyz", "http://benhowbrook.xyz"]) {
      const res = await fetch(`${base}/api/public/research`, { headers: { Origin: origin } });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("vary")).toContain("Origin");
    }
    const none = await fetch(`${base}/api/public/research`);
    expect(none.headers.get("access-control-allow-origin")).toBeNull();
  });
  it("caches between requests", async () => {
    const before = calls;
    await fetch(`${base}/api/public/research`);
    await fetch(`${base}/api/public/research`);
    expect(calls).toBe(before);
  });
  it("is read-only (POST not handled)", async () => {
    const res = await fetch(`${base}/api/public/research`, { method: "POST" });
    expect(res.status).toBe(404);
  });
});

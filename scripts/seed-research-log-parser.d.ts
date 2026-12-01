export interface ParsedEntry {
    slug: string;
    kind: "log" | "essay";
    title: string;
    entry_date: string;
    question?: string;
    method?: string;
    result?: string;
    verdict?: string;
    consequence?: string;
    body?: string;
    tags?: string;
    supersedes_id?: number;
}
export declare function extractField(block: string, name: string): string | null;
export declare function toSlug(rawDate: string, title: string): string;
export declare function parseSeedFile(content: string): ParsedEntry[];
//# sourceMappingURL=seed-research-log-parser.d.ts.map
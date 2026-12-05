import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  buildXlsx,
  columnLetter,
  crc32,
  excelSerial,
  safeSheetName,
  workbookFiles,
  xmlText,
  zip,
} from "../../src/server/xlsx";

/** Minimal ZIP reader (local headers) — independent from the writer. */
function unzip(buf: Buffer): Map<string, { data: Buffer; crc: number }> {
  const out = new Map<string, { data: Buffer; crc: number }>();
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8);
    const crc = buf.readUInt32LE(p + 14);
    const csize = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const extraLen = buf.readUInt16LE(p + 28);
    const name = buf.subarray(p + 30, p + 30 + nameLen).toString("utf8");
    const start = p + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + csize);
    out.set(name, { data: method === 8 ? inflateRawSync(raw) : Buffer.from(raw), crc });
    p = start + csize;
  }
  // End-of-central-directory record must be present with the right count.
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocd).toBeGreaterThan(0);
  expect(buf.readUInt16LE(eocd + 10)).toBe(out.size);
  return out;
}

describe("xlsx — helpers", () => {
  it("crc32 matches the standard check value", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("columnLetter handles the Z → AA boundary", () => {
    expect([0, 25, 26, 27, 51, 52, 701, 702].map(columnLetter)).toEqual([
      "A", "Z", "AA", "AB", "AZ", "BA", "ZZ", "AAA",
    ]);
  });

  it("safeSheetName strips forbidden chars, truncates to 31 and dedupes", () => {
    const used = new Set<string>();
    expect(safeSheetName("Ventes: a/b [1]?", used)).toBe("Ventes  a b  1");
    expect(safeSheetName("", used)).toBe("Feuille");
    const long = "X".repeat(40);
    const a = safeSheetName(long, used);
    const b = safeSheetName(long, used);
    expect(a).toHaveLength(31);
    expect(b).toHaveLength(31);
    expect(b.endsWith(" (2)")).toBe(true);
    expect(safeSheetName("feuille", used)).toBe("feuille (2)"); // case-insensitive
  });

  it("xmlText escapes markup and drops XML-forbidden control chars", () => {
    expect(xmlText(`<a href="x">&</a>\u0001\u0008ok\tkeep\n`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;ok\tkeep\n",
    );
  });

  it("excelSerial converts an instant to the organisation's local time", () => {
    // 2026-12-04 22:30 UTC = 2026-12-05 00:30 in Lubumbashi (UTC+2).
    const d = new Date("2026-12-04T22:30:00Z");
    const lub = excelSerial(d, "Africa/Lubumbashi");
    const utc = excelSerial(d, "UTC");
    expect(lub - utc).toBeCloseTo(2 / 24, 9);
    // Day part: 2026-12-05 = 46361 in the 1900 system.
    expect(Math.floor(lub)).toBe(46361);
    expect(excelSerial(new Date("1900-03-01T00:00:00Z"), "UTC")).toBe(61);
  });
});

describe("xlsx — zip container", () => {
  it("round-trips files with correct CRCs (deflated)", () => {
    const files: Array<[string, string]> = [
      ["a.txt", "bonjour ".repeat(200)],
      ["dir/é.xml", "<x>é — ç</x>"],
    ];
    const z = zip(files, new Date("2026-12-04T10:00:00Z"));
    const back = unzip(z);
    for (const [name, content] of files) {
      const entry = back.get(name);
      expect(entry, name).toBeDefined();
      expect(entry!.data.toString("utf8")).toBe(content);
      expect(entry!.crc).toBe(crc32(Buffer.from(content, "utf8")));
    }
    expect(z.length).toBeLessThan(1600 + 200); // deflate actually compresses
  });
});

describe("xlsx — workbook", () => {
  const sheets = [
    {
      name: "Ventes",
      columns: [
        { header: "Date", type: "date" as const },
        { header: "Client" },
        { header: "Total USD", type: "money2" as const },
        { header: "Total FC", type: "money0" as const },
      ],
      rows: [
        [new Date("2026-12-04T08:00:00Z"), "=HYPERLINK(\"http://x\")", 12.5, 30000],
        [null, "+1-1", Number.NaN, undefined],
        [new Date("invalid"), "@SUM(A1)", 0, -5],
      ],
    },
    { name: "Ventes", columns: [{ header: "Seul" }], rows: [] },
  ];

  it("contains the mandatory OOXML parts and unique sheet names", () => {
    const parts = new Map(workbookFiles(sheets, { timeZone: "Africa/Lubumbashi" }));
    for (const p of [
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/worksheets/sheet1.xml",
      "xl/worksheets/sheet2.xml",
    ]) {
      expect(parts.has(p), p).toBe(true);
    }
    const wb = parts.get("xl/workbook.xml")!;
    expect(wb).toContain('name="Ventes"');
    expect(wb).toContain('name="Ventes (2)"');
  });

  it("never emits formulas: text that looks like a formula stays inline text", () => {
    const parts = new Map(workbookFiles(sheets, { timeZone: "UTC" }));
    const s1 = parts.get("xl/worksheets/sheet1.xml")!;
    expect(s1).not.toMatch(/<f[ >]/);
    expect(s1).toContain('t="inlineStr"><is><t xml:space="preserve">=HYPERLINK(&quot;http://x&quot;)</t>');
    expect(s1).toContain(">+1-1</t>");
    expect(s1).toContain(">@SUM(A1)</t>");
  });

  it("skips empty / non-finite / invalid values and styles numbers", () => {
    const s1 = new Map(workbookFiles(sheets, { timeZone: "UTC" })).get("xl/worksheets/sheet1.xml")!;
    expect(s1).not.toContain("NaN");
    expect(s1).not.toMatch(/<c r="A3"/); // null date
    expect(s1).not.toMatch(/<c r="C3"/); // NaN
    expect(s1).not.toMatch(/<c r="A4"/); // invalid Date
    expect(s1).toMatch(/<c r="C2" s="3"><v>12.5<\/v><\/c>/);
    expect(s1).toMatch(/<c r="D2" s="4"><v>30000<\/v><\/c>/);
    expect(s1).toMatch(/<c r="A2" s="2"><v>46360\.333/); // 08:00 UTC
    expect(s1).toContain('state="frozen"');
    expect(s1).toContain('<autoFilter ref="A1:D4"/>');
  });

  it("buildXlsx produces a readable zip whose parts are well-formed-ish XML", () => {
    const buf = buildXlsx(sheets, { timeZone: "Africa/Lubumbashi" });
    expect(buf.subarray(0, 2).toString()).toBe("PK");
    const files = unzip(buf);
    expect(files.size).toBeGreaterThanOrEqual(7);
    for (const [name, { data, crc }] of files) {
      expect(crc32(data), name).toBe(crc);
      const xml = data.toString("utf8");
      if (name.endsWith(".xml") || name.endsWith(".rels")) {
        expect(xml.startsWith("<?xml"), name).toBe(true);
        // No raw ampersand that isn't an entity.
        expect(xml, name).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;|#)/);
      }
    }
  });
});

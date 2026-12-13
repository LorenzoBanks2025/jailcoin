// Rebuilds rows.jsonl from saved HTML pages. No network. Use after a parser fix.
// Strict row rule: exactly 9 direct cells, first cell is a numeric MDOC number,
// and the row links to detail.pl — this rejects the layout wrapper <tr>.

import * as cheerio from "cheerio";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node reparse.mjs <snapshotDir>");
  process.exit(1);
}
const pagesDir = path.join(dir, "pages");
const norm = (s) => (s || "").replace(/\s+/g, " ").trim();

export function parsePage(html) {
  const $ = cheerio.load(html);
  const text = norm($("body").text());
  const m = text.match(/Currently viewing matches\s*(\d+)\s*-\s*(\d+)\s*of\s*(\d+)/i);
  const rows = [];

  $("tr").each((_, tr) => {
    const cells = $(tr).children("td");
    if (cells.length !== 9) return;
    if (!/^\d{1,6}$/.test(norm(cells.eq(0).text()))) return; // MDOC numbers run 1-6 digits
    const link = cells.eq(0).find('a[href*="detail.pl?mdoc_number1="]').first();
    if (!link.length) return;

    const href = link.attr("href");
    const cellText = cells.map((__, td) => norm($(td).text())).get();
    rows.push({
      mdoc_number: (href.match(/mdoc_number1=(\d+)/) || [])[1] || null,
      detail_path: href,
      name: cellText[1],
      photo_path: $(tr).find("img").first().attr("src") || null,
      has_photo: ($(tr).find("img").first().attr("src") || "").includes("/mdoc_photos/"),
      status: cellText[3],
      date_of_birth: cellText[4],
      race: cellText[5],
      gender: cellText[6],
      earliest_release_date: cellText[7],
      location: cellText[8],
      cells: cellText,
    });
  });

  return { total: m ? Number(m[3]) : null, rows };
}

const files = (await readdir(pagesDir)).filter((f) => f.endsWith(".html")).sort();
const out = [];
const raw = [];
const seen = new Map();
let total = null;

for (const f of files) {
  const page = Number((f.match(/page-(\d+)/) || [])[1]);
  const { total: t, rows } = parsePage(await readFile(path.join(pagesDir, f), "utf8"));
  if (t && !total) total = t;
  for (const r of rows) {
    const rec = { page, ...r };
    out.push(JSON.stringify(rec));
    raw.push(JSON.stringify({ page, cells: r.cells }));
    if (!seen.has(r.mdoc_number)) seen.set(r.mdoc_number, page);
  }
}

await writeFile(path.join(dir, "rows.jsonl"), out.join("\n") + "\n");
await writeFile(path.join(dir, "raw_rows.jsonl"), raw.join("\n") + "\n");
await writeFile(
  path.join(dir, "meta.json"),
  JSON.stringify(
    {
      reparsed_at: new Date().toISOString(),
      pages: files.length,
      rows: out.length,
      unique: seen.size,
      reported_total: total,
      parser: "strict-9-cells",
    },
    null,
    2
  )
);
console.log(`pages=${files.length} rows=${out.length} unique=${seen.size} reported=${total}`);

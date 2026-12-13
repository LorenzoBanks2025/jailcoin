// Full-roster crawler for the Maine DOC adult resident / community client search.
//
// Access flow (verified 2026-12-13):
//   1. GET search.pl            -> sets session cookie `mdoc=<32 hex>`
//   2. POST results.pl (form)   -> 302 back to search.pl, stores the search server-side
//   3. GET results.pl?start_limit=<n>&order_by=last_name  -> 30 rows, with that cookie
// A request without the cookie, or with an expired one, returns the search form (302/69070 bytes).
//
// Usage: node crawl.mjs [--max-pages N] [--delay MS] [--out DIR]

import * as cheerio from "cheerio";
import { mkdir, writeFile, appendFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const BASE = "https://apps1.web.maine.gov/cgi-bin/online/correctionssearch";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PAGE_SIZE = 30;

const FORM = {
  mdoc_number: "", first_name: "", middle_name: "", last_name: "",
  gender: "", age_from: "", age_to: "", weight_from: "", weight_to: "",
  feet_from: "", inches_from: "", feet_to: "", inches_to: "",
  eyecolor: "", haircolor: "", race: "", mark: "", status: "",
  location: "", mejis_index: "", submit: "Search",
};

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const MAX_PAGES = Number(arg("max-pages", "400"));
const DELAY = Number(arg("delay", "1500"));
const OUT = arg("out", path.join("data", "snapshots", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)));
const PAGES_DIR = path.join(OUT, "pages");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => (s || "").replace(/\s+/g, " ").trim();

// --- session -----------------------------------------------------------------
let cookie = null;
let sessionAt = 0;

async function bootstrap() {
  const res = await fetch(`${BASE}/search.pl`, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(45_000),
  });
  const set = res.headers.getSetCookie?.() ?? [];
  const m = set.map((c) => c.match(/^mdoc=([^;]+)/)).find(Boolean);
  if (!m) throw new Error("no mdoc cookie from search.pl");
  cookie = `mdoc=${m[1]}`;

  const post = await fetch(`${BASE}/results.pl`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "User-Agent": UA,
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: `${BASE}/search.pl`,
      Cookie: cookie,
    },
    body: new URLSearchParams(FORM).toString(),
    signal: AbortSignal.timeout(45_000),
  });
  sessionAt = Date.now();
  console.error(`bootstrap: cookie ok, POST -> ${post.status}`);
}

async function getPage(start, attempt = 1) {
  const url = `${BASE}/results.pl?start_limit=${start}&order_by=last_name`;
  try {
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": UA, Accept: "text/html", Referer: `${BASE}/search.pl`, Cookie: cookie },
      signal: AbortSignal.timeout(45_000),
    });
    if (res.status === 302 || res.status === 303) throw new SessionError("redirected to form");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    if (!/Currently viewing matches/i.test(html)) throw new SessionError("no results marker");
    return html;
  } catch (err) {
    if (attempt >= 4) throw err;
    if (err instanceof SessionError) {
      console.error("  session lost, re-bootstrapping");
      await bootstrap();
      await sleep(1500);
    } else {
      const wait = 3000 * 2 ** (attempt - 1);
      console.error(`  retry ${attempt} in ${wait}ms: ${err.message}`);
      await sleep(wait);
    }
    return getPage(start, attempt + 1);
  }
}

class SessionError extends Error {}

// --- parse -------------------------------------------------------------------
function parsePage(html) {
  const $ = cheerio.load(html);
  const text = norm($("body").text());
  const totalMatch = text.match(/Currently viewing matches\s*(\d+)\s*-\s*(\d+)\s*of\s*(\d+)/i);
  const rows = [];

  $("tr").each((_, tr) => {
    // strict: 9 direct cells, numeric MDOC in cell 0. Rejects the layout wrapper <tr>.
    const cells = $(tr).children("td");
    if (cells.length !== 9) return;
    if (!/^\d{1,6}$/.test(norm(cells.eq(0).text()))) return; // MDOC numbers run 1-6 digits
    const link = cells.eq(0).find('a[href*="detail.pl?mdoc_number1="]').first();
    if (!link.length) return;

    const href = link.attr("href") || "";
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

  return {
    total: totalMatch ? Number(totalMatch[3]) : null,
    from: totalMatch ? Number(totalMatch[1]) : null,
    to: totalMatch ? Number(totalMatch[2]) : null,
    rows,
  };
}

// --- main --------------------------------------------------------------------
async function main() {
  await mkdir(PAGES_DIR, { recursive: true });
  const ROWS = path.join(OUT, "rows.jsonl");
  const RAW = path.join(OUT, "raw_rows.jsonl");
  if (!existsSync(ROWS)) await writeFile(ROWS, "");
  if (!existsSync(RAW)) await writeFile(RAW, "");

  console.log(`out=${OUT} delay=${DELAY}ms maxPages=${MAX_PAGES}`);
  await bootstrap();

  let total = null;
  let start = 0;
  let page = 0;
  let rowsTotal = 0;
  const seen = new Set();
  let empties = 0;

  while (page < MAX_PAGES) {
    const file = path.join(PAGES_DIR, `page-${String(page).padStart(3, "0")}.html`);
    let html;
    if (existsSync(file)) {
      html = await readFile(file, "utf8");
      if (!/Currently viewing matches/i.test(html)) html = await getPage(start);
    } else {
      if (Date.now() - sessionAt > 8 * 60 * 1000) await bootstrap();
      html = await getPage(start);
      await writeFile(file, html);
      await sleep(DELAY + Math.floor(Math.random() * 600));
    }

    const parsed = parsePage(html);
    if (parsed.total && total === null) total = parsed.total;

    if (parsed.rows.length === 0) {
      if (++empties >= 2) { console.error(`page ${page}: empty twice, stop`); break; }
    } else {
      empties = 0;
      await appendFile(ROWS, parsed.rows.map((r) => JSON.stringify({ page, start, ...r })).join("\n") + "\n");
      await appendFile(RAW, parsed.rows.map((r) => JSON.stringify({ page, cells: r.cells })).join("\n") + "\n");
      for (const r of parsed.rows) seen.add(r.mdoc_number);
      rowsTotal += parsed.rows.length;
    }

    console.log(`page ${page} start=${start} rows=${parsed.rows.length} unique=${seen.size}${total ? ` / ${total}` : ""}`);
    page += 1;
    start += PAGE_SIZE;
    if (total && start >= total) break;
  }

  const meta = {
    source: `${BASE}/results.pl`,
    access_flow: "GET search.pl (cookie) -> POST results.pl -> GET results.pl?start_limit=N&order_by=last_name",
    crawled_at: new Date().toISOString(),
    pages: page,
    rows: rowsTotal,
    unique_mdoc_numbers: seen.size,
    reported_total: total,
    delay_ms: DELAY,
  };
  await writeFile(path.join(OUT, "meta.json"), JSON.stringify(meta, null, 2));
  console.log(JSON.stringify(meta, null, 2));
}

main().catch((err) => { console.error("FATAL", err); process.exit(1); });

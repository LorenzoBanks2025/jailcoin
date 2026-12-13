// Development only: serve web/ on port 3200 so the pages can be opened before the API serves
// them at /app. It proxies nothing. The pages call /api/v1 on the same origin, so to use this
// server against the real API, start the API with CORS_ORIGIN=http://localhost:3200:
//
//   CORS_ORIGIN=http://localhost:3200 node api/server.mjs
//   node web/serve.mjs
//
// The normal path is the API itself: http://localhost:3000/app

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";

const PORT = Number(process.env.PORT || 3200);
const ROOT = path.dirname(new URL(import.meta.url).pathname);
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT + path.sep)) {
    res.writeHead(403, { "content-type": "text/plain" });
    return res.end("forbidden");
  }
  try {
    const buf = await readFile(file);
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] || "application/octet-stream",
      "cache-control": "no-store",
    });
    return res.end(buf);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    return res.end(`not found: ${rel}`);
  }
}).listen(PORT, "0.0.0.0", () => {
  console.log(`web/ on http://0.0.0.0:${PORT}  (development only; the API serves it at /app)`);
});

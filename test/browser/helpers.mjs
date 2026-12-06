// Shared helpers for the browser suite: a static server on two origins and Playwright pages.
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TYPES = { ".js": "text/javascript", ".html": "text/html", ".map": "application/json", ".txt": "text/plain" };

/** A mono 16-bit PCM WAV of `seconds` of silence. */
function wav(seconds, rate = 8000) {
  const data = rate * seconds * 2;
  const b = Buffer.alloc(44 + data);
  b.write("RIFF", 0); b.writeUInt32LE(36 + data, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(data, 40);
  return b;
}

/**
 * Generated responses, for package tests. Any `?delay=ms` holds the response back.
 *   /gen/bytes?n=…  n bytes (byte i = i % 251)
 *   /gen/json?n=…   a JSON array of n numbers
 *   /gen/audio.wav?s=…  a WAV of s seconds
 *   /gen/missing    404
 */
function generate(url) {
  switch (url.pathname) {
    case "/gen/bytes": {
      const n = Number(url.searchParams.get("n") ?? 1024);
      const b = Buffer.alloc(n);
      for (let i = 0; i < n; i++) b[i] = i % 251;
      return { type: "application/octet-stream", body: b };
    }
    case "/gen/json": {
      const n = Number(url.searchParams.get("n") ?? 10);
      return { type: "application/json", body: JSON.stringify(Array.from({ length: n }, (_, i) => i)) };
    }
    case "/gen/audio.wav":
      return { type: "audio/wav", body: wav(Number(url.searchParams.get("s") ?? 1)) };
    default:
      return null;
  }
}

/** Serves /dist/*, /fixtures/* (from test/browser/fixtures) and /gen/*. `hits(path)` counts requests. */
export async function startServer() {
  const hits = new Map();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    hits.set(url.pathname + url.search, (hits.get(url.pathname + url.search) ?? 0) + 1);
    if (url.pathname.startsWith("/gen/")) {
      const delay = Number(url.searchParams.get("delay") ?? 0);
      if (delay) await sleep(delay);
      const out = generate(url);
      if (!out) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": out.type, "cache-control": "no-store" });
      res.end(out.body);
      return;
    }
    const pathname = decodeURIComponent(url.pathname);
    const rel = pathname.startsWith("/fixtures/")
      ? path.join("test/browser", pathname)
      : pathname.startsWith("/dist/")
        ? pathname.slice(1)
        : null;
    if (!rel || rel.includes("..")) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await readFile(path.join(root, rel));
      res.writeHead(200, { "content-type": TYPES[path.extname(rel)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  // Same server, two different origins (localhost vs 127.0.0.1).
  return {
    A: `http://localhost:${port}`,
    B: `http://127.0.0.1:${port}`,
    /** requests seen for a path including its query string, e.g. "/gen/bytes?n=10" */
    hits: (pathAndQuery) => hits.get(pathAndQuery) ?? 0,
    close: () => new Promise((r) => server.close(r)),
  };
}

export async function launch() {
  return chromium.launch({ args: ["--host-resolver-rules=MAP localhost 127.0.0.1"] });
}

let channelCounter = 0;
/** A fresh channel name per test keeps workers and state isolated. */
export const freshChannel = () => `t${process.pid}-${++channelCounter}`;

/** Open a page and wait until PostalWorker has started. Collects page errors and console warnings. */
export async function openPage(context, url) {
  const page = await context.newPage();
  page.problems = [];
  page.on("pageerror", (e) => page.problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") page.problems.push(`${m.type()}: ${m.text()}`);
  });
  await page.goto(url);
  await page.waitForFunction(() => window.ready === true, null, { timeout: 10_000, polling: 50 });
  return page;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` in a page/frame until it returns truthy, or fail with the last value. */
export async function eventually(target, fn, arg, { timeout = 3000, label = "condition" } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await target.evaluate(fn, arg);
    if (last) return last;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}; last value: ${JSON.stringify(last)}`);
}

/** Log entries named `name` in a page or frame. */
export const logOf = (target, name) => target.evaluate((n) => window.log.filter((e) => e.name === n), name);

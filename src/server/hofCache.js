// Permanent cache for Hall of Fame results. A finished season never changes,
// so each league's season list and per-season awards are computed from
// Firestore once, then kept both in memory and as a JSON file on disk —
// surviving restarts/redeploys, so Firestore is never read for them again.
// Same folder as the poller's games-cache.json (src/server/data, gitignored,
// and the directory the Docker setup mounts as a persistent volume).
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(__dirname, "data", "hall-of-fame");

const memory = new Map();

// Keys are built from a league id + year; anything outside [A-Za-z0-9_-] is
// replaced so a key can never point a read/write outside CACHE_DIR.
function fileFor(key) {
  return path.join(CACHE_DIR, `${key.replace(/[^\w-]/g, "_")}.json`);
}

export function getCached(key) {
  if (memory.has(key)) return memory.get(key);
  try {
    const value = JSON.parse(fs.readFileSync(fileFor(key), "utf8"));
    memory.set(key, value);
    return value;
  } catch {
    return undefined; // not cached yet (or an unreadable file — just recompute)
  }
}

export function setCached(key, value) {
  memory.set(key, value);
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(fileFor(key), JSON.stringify(value));
  } catch (err) {
    // Disk write failing just means one extra Firestore read after a
    // restart — never worth failing the request over.
    console.error(`[hofCache] Could not write ${key}:`, err.message);
  }
}

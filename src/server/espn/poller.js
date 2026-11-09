import axios from "axios";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { db } from "../firebaseAdmin.js";
import { mapEspnWeekToGames } from "./mapGames.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_PATH = path.join(__dirname, "..", "data", "games-cache.json");

const TOTAL_WEEKS = 18;
const SEASON_TYPE = 2; // regular season, matches the old scraper
const LIVE_INTERVAL_MS = 60 * 1000; // 60s while any game is in progress
const IDLE_INTERVAL_MS = 10 * 60 * 1000; // 10min otherwise, matches the old cron cadence
const FIRESTORE_TIMEOUT_MS = 30 * 1000;

let latestGames = [];
let lastUpdated = null;
let pollTimer = null;

function loadDiskCache() {
  try {
    const raw = fs.readFileSync(CACHE_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function writeDiskCache(games) {
  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(games, null, 2));
}

async function fetchWeek(year, week) {
  const url = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard";
  const { data } = await axios.get(url, {
    params: { year, seasontype: SEASON_TYPE, week },
    timeout: 10000,
  });
  return mapEspnWeekToGames(data, week);
}

// ESPN stops including the odds object once a game leaves "Scheduled" (it's
// posted pre-kickoff market data, not a live feed), so a freshly-fetched
// in-progress or completed game always has null moneylines. winProbability.js
// anchors its live win-probability curve to the pre-game line for a smooth
// transition at kickoff, so that line has to survive somewhere past the
// moment ESPN stops sending it — carry it forward from whatever this same
// game looked like on the previous poll, where it was presumably captured
// while still Scheduled.
function carryForwardOdds(freshWeek, previousWeek) {
  if (!previousWeek) return freshWeek;
  for (const game of freshWeek.games) {
    const prevGame = previousWeek.games.find((g) => g.homeTeam === game.homeTeam && g.awayTeam === game.awayTeam);
    if (game.homeMoneyline == null && game.awayMoneyline == null) {
      if (prevGame?.homeMoneyline != null && prevGame?.awayMoneyline != null) {
        game.homeMoneyline = prevGame.homeMoneyline;
        game.awayMoneyline = prevGame.awayMoneyline;
      }
    }
    if (game.spread == null && game.overUnder == null) {
      if (prevGame?.spread != null && prevGame?.overUnder != null) {
        game.spread = prevGame.spread;
        game.overUnder = prevGame.overUnder;
      }
    }
  }
  return freshWeek;
}

// Firestore calls have no built-in deadline, and scheduleNextPoll() only
// queues the next poll after this one settles — so a single hung call (seen
// in prod on 2026-11-05, likely a dropped connection on the Pi) silently
// stopped all polling for days. Cap them so a hang becomes a normal failed
// cycle and the loop keeps going.
function withTimeout(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${FIRESTORE_TIMEOUT_MS / 1000}s`)), FIRESTORE_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function getSeasonYear() {
  const snap = await withTimeout(db.collection("config").doc("season").get(), "Season config read");
  return snap.data()?.year;
}

async function pollOnce() {
  const year = await getSeasonYear();
  const previous = latestGames.length ? latestGames : loadDiskCache();
  const results = [];

  for (let week = 1; week <= TOTAL_WEEKS; week++) {
    const prevWeek = previous.find((w) => w.week === week);
    try {
      results.push(carryForwardOdds(await fetchWeek(year, week), prevWeek));
    } catch (err) {
      console.error(`[poller] Week ${week} fetch failed, keeping previous data:`, err.message);
      results.push(prevWeek || { week, games: [] });
    }
  }

  latestGames = results;
  lastUpdated = new Date();
  writeDiskCache(latestGames);

  await withTimeout(
    db.collection("seasons").doc(String(year)).set({ games: latestGames }, { merge: true }),
    "Season games write"
  );

  const anyInProgress = results.some((w) => w.games.some((g) => g.status === "In Progress"));
  return anyInProgress;
}

async function scheduleNextPoll() {
  let anyInProgress = false;
  try {
    anyInProgress = await pollOnce();
  } catch (err) {
    console.error("[poller] Poll cycle failed:", err.message);
  }

  const nextInterval = anyInProgress ? LIVE_INTERVAL_MS : IDLE_INTERVAL_MS;
  console.log(
    `[poller] Poll complete. ${anyInProgress ? "Live game in progress" : "No live games"} — next poll in ${nextInterval / 1000}s.`
  );
  pollTimer = setTimeout(scheduleNextPoll, nextInterval);
}

export function startPoller() {
  latestGames = loadDiskCache();
  scheduleNextPoll();
}

export function stopPoller() {
  clearTimeout(pollTimer);
}

export function getGames() {
  return latestGames;
}

export function getLastUpdated() {
  return lastUpdated;
}

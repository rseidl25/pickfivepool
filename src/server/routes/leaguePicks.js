import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { requireOpenSeason } from "../middleware/seasonLock.js";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { db } from "../firebaseAdmin.js";
import * as store from "../store.js";
import { getGames } from "../espn/poller.js";
import { computeScores } from "../scoring.js";
import { simulateWeekChances } from "../winProbability.js";
import { sortedScoredWeeks, resolveWeekWinners, isWeekComplete } from "../weekWinners.js";
import { getCached, setCached } from "../hofCache.js";

const router = Router({ mergeParams: true }); // mergeParams lets it see :id from the parent mount

const TOTAL_WEEKS = 18;

// Shared across both Hall of Fame routes below (not one each) — they're the
// two endpoints that read archived-season data straight from Firestore, so
// 3/hour caps the combined cost of hammering either one. Only cache MISSES
// count against it (see serveCachedOrRateLimit): a finished season never
// changes, so once anyone in the league has loaded it, the result is saved
// to the Pi's disk (hofCache.js) and served to every member/device from
// there forever — Firestore is only ever read once per league per season.
const hallOfFameRateLimit = createRateLimiter({ max: 3, windowMs: 60 * 60 * 1000 });

function serveCachedOrRateLimit(getKey) {
  return (req, res, next) => {
    const cached = getCached(getKey(req));
    if (cached) return res.json(cached);
    hallOfFameRateLimit(req, res, next);
  };
}

function requireLeagueMember(req, res, next) {
  const league = store.getLeague(req.params.id);
  if (!league || !league.members.has(req.uid)) {
    return res.status(403).json({ error: "Not a member of this league" });
  }
  req.league = league;
  next();
}

// A member's picks are invisible to the rest of the league — leaderboard,
// stats, hate-watch, everywhere — until they've submitted ALL of them.
// Otherwise other members could watch someone's in-progress picks update
// live before that member has locked anything in. Members who haven't
// submitted yet simply have no entry here, so downstream code (which already
// has to handle "no picks yet" as a zero/empty state) treats them the same
// as a brand-new member.
function submittedSeasonPicks(league) {
  const filtered = new Map();
  for (const [uid, weeksMap] of league.seasonPicks.entries()) {
    if (league.submissions.get(uid)?.submitted) filtered.set(uid, weeksMap);
  }
  return filtered;
}

// Every current member appears, even ones with zero picks so far — deriving
// this from `scores` alone would silently drop anyone who hasn't picked a
// single team yet (computeScores only has entries for uids with picks).
function scoresWithNames(scores, league) {
  return [...league.members.keys()]
    .map((uid) => {
      const data = scores[uid] || { overall: 0, weeks: {} };
      return {
        uid,
        displayName: league.members.get(uid)?.displayName || null,
        photoURL: league.members.get(uid)?.photoURL || null,
        overall: data.overall,
        weeks: data.weeks,
      };
    })
    .sort((a, b) => b.overall - a.overall);
}

// GET /api/leagues/:id/scores
router.get("/scores", requireAuth, requireLeagueMember, (req, res) => {
  const scores = computeScores(submittedSeasonPicks(req.league), getGames());
  res.json(scoresWithNames(scores, req.league));
});

// Every player's "chance to win the week" — the exact figure My Week shows
// each of them (simulateWeekChances, run once per player). That's one full
// enumeration per player, measured at ~2s for a 16-player league with 16
// games still undecided (on a desktop; the Pi is slower), so results are
// cached per league+week and only recomputed when the inputs actually
// change: the week's games (scores/clock/odds) or the submitted picks.
// Early in the week — the expensive case — nothing changes for days.
const weekChanceCache = new Map(); // `${leagueId}:${weekKey}` -> { inputKey, chances }

function weekWinChances(leagueId, picksMap, gamesForWeek, weekKey) {
  const weekPicks = [...picksMap.entries()]
    .filter(([, weeksMap]) => weeksMap.get(weekKey))
    .map(([uid, weeksMap]) => [uid, weeksMap.get(weekKey)]);
  const inputKey = JSON.stringify([gamesForWeek, weekPicks]);
  const cacheKey = `${leagueId}:${weekKey}`;
  const cached = weekChanceCache.get(cacheKey);
  if (cached?.inputKey === inputKey) return cached.chances;

  const chances = {};
  for (const [uid] of weekPicks) {
    chances[uid] = simulateWeekChances(picksMap, gamesForWeek, weekKey, uid).winChancePct;
  }
  weekChanceCache.set(cacheKey, { inputKey, chances });
  return chances;
}

// GET /api/leagues/:id/stats?week=N — in-season fun stats. `week` (the
// dashboard's current week) is optional; with it, each player also gets
// winChancePct, their chance to win that week.
router.get("/stats", requireAuth, requireLeagueMember, (req, res) => {
  const league = req.league;
  const games = getGames();
  const picksMap = submittedSeasonPicks(league);
  const scores = computeScores(picksMap, games);

  const weekNum = parseInt(req.query.week, 10);
  const gamesForWeek = games.find((g) => g.week === weekNum)?.games || [];
  const winChances = gamesForWeek.length ? weekWinChances(req.params.id, picksMap, gamesForWeek, `week${weekNum}`) : {};

  const sortedWeeks = sortedScoredWeeks(scores);
  const resolved = resolveWeekWinners(scores, games);
  const weekWinners = Object.fromEntries(sortedWeeks.map((w) => [w, resolved[w].winners]));
  // Win % is "so far": only weeks whose games are all final count, on both
  // sides of the fraction. Every submitted member has picks for all 18 weeks,
  // so dividing by weeks-with-picks would always divide by 18.
  const completedWeeks = sortedWeeks.filter((w) => isWeekComplete(games, parseInt(w.replace("week", ""), 10)));

  const stats = Object.entries(scores).map(([uid, data]) => {
    let highestWeek = null;
    for (const [week, weekData] of Object.entries(data.weeks)) {
      if (!highestWeek || weekData.total > highestWeek.total) {
        highestWeek = { week, total: weekData.total };
      }
    }

    const weeksWon = sortedWeeks.filter((w) => weekWinners[w].includes(uid)).length;
    const completedWeeksWon = completedWeeks.filter((w) => weekWinners[w].includes(uid)).length;

    let currentStreak = 0;
    for (let i = sortedWeeks.length - 1; i >= 0; i--) {
      if (weekWinners[sortedWeeks[i]].includes(uid)) currentStreak++;
      else break;
    }

    return {
      uid,
      displayName: league.members.get(uid)?.displayName || null,
      highestWeek,
      weeksWon,
      winPct: completedWeeks.length ? completedWeeksWon / completedWeeks.length : 0,
      currentStreak,
      winChancePct: winChances[uid] ?? null,
    };
  });

  // Alphabetical by player name (case-insensitive); nameless entries last.
  stats.sort((a, b) => {
    if (!a.displayName || !b.displayName) return !a.displayName - !b.displayName;
    return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
  });

  res.json(stats);
});

// Points earned so far this week from already-COMPLETED games only — the
// caller's/an opponent's "locked in" floor, used as the hate-watch threshold.
function decidedTotalForWeek(weekData, gamesForWeek) {
  let total = 0;
  for (const pick of weekData?.teamsPicked || []) {
    const game = gamesForWeek.find((g) => g.homeTeam.includes(pick.team) || g.awayTeam.includes(pick.team));
    if (!game || game.status !== "Completed") continue;
    const winner = game.homeScore === game.awayScore ? null : game.homeScore > game.awayScore ? game.homeTeam : game.awayTeam;
    if (winner && winner.includes(pick.team)) {
      const isBonus = pick.team === weekData.bonusPick;
      const actualScore = game.homeTeam.includes(pick.team) ? game.homeScore : game.awayScore;
      total += isBonus ? 10 + actualScore : 10;
    }
  }
  return total;
}

// My Week's win / top-3 chances and rooting guide: the one expensive part of
// the tab (a full enumeration of the week's undecided games, see
// winProbability.js). Saved per player and only recomputed when something it
// depends on changes — the week's games (scores, clock, odds), anyone's
// picks for the week, or the season standings — so reopening My Week, or a
// whole league checking it on a quiet Saturday, costs nothing after the
// first load.
const myWeekChanceCache = new Map(); // `${leagueId}:${weekKey}:${uid}` -> { inputKey, result }

function myWeekChances(leagueId, league, uid, weekKey, gamesForWeek) {
  const myWeekData = league.seasonPicks.get(uid)?.get(weekKey);
  const bonusPick = myWeekData?.bonusPick || null;

  // Season points from every OTHER week (this week's total is added back in
  // per simulated outcome), so the rooting guide can rank on the overall
  // leaderboard, not just this week's.
  const submittedPicks = submittedSeasonPicks(league);
  const allScores = computeScores(submittedPicks, getGames());
  const priorOverall = {};
  for (const [id, data] of Object.entries(allScores)) {
    priorOverall[id] = data.overall - (data.weeks[weekKey]?.total ?? 0);
  }

  const weekPicks = [...submittedPicks.entries()].map(([id, weeksMap]) => [id, weeksMap.get(weekKey) || null]);
  const inputKey = JSON.stringify([gamesForWeek, weekPicks, priorOverall, myWeekData || null]);
  const cacheKey = `${leagueId}:${weekKey}:${uid}`;
  const cached = myWeekChanceCache.get(cacheKey);
  if (cached?.inputKey === inputKey) return cached.result;

  const { winChancePct, top3ChancePct, winProbability, expectedRank, rootingGuide } =
    simulateWeekChances(submittedPicks, gamesForWeek, weekKey, uid, priorOverall);

  // Context for each guide row: how many OTHER players picked each side.
  const othersPicked = {};
  for (const [id, weeksMap] of submittedPicks.entries()) {
    if (id === uid) continue;
    for (const pick of weeksMap.get(weekKey)?.teamsPicked || []) {
      othersPicked[pick.team] = (othersPicked[pick.team] || 0) + 1;
    }
  }
  const myTeams = new Set((myWeekData?.teamsPicked || []).map((p) => p.team));
  const guide = rootingGuide && {
    winProbability,
    expectedRank,
    games: rootingGuide.map((g) => ({
      ...g,
      homeOthers: othersPicked[g.homeTeam] || 0,
      awayOthers: othersPicked[g.awayTeam] || 0,
      mine: myTeams.has(g.homeTeam) ? g.homeTeam : myTeams.has(g.awayTeam) ? g.awayTeam : null,
      myBonus: bonusPick && (g.homeTeam === bonusPick || g.awayTeam === bonusPick),
    })),
  };

  const result = { winChancePct, top3ChancePct, rootingGuide: guide };
  myWeekChanceCache.set(cacheKey, { inputKey, result });
  return result;
}

// Everything on My Week except the chances: your picks and their points,
// hate-watch, most picked. Cheap — no simulation.
function myWeekBasics(league, uid, week, weekKey, gamesForWeek) {
  const myWeekData = league.seasonPicks.get(uid)?.get(weekKey);
  const bonusPick = myWeekData?.bonusPick || null;
  const teamsToWatch = (myWeekData?.teamsPicked || [])
    .map((p) => p.team)
    .filter((team) => team !== bonusPick);

  // Scored per-team points for the caller's own picks — computed directly
  // from their raw picks (not submittedSeasonPicks), since the "hidden until
  // fully submitted" rule is about shielding picks from OTHER members, not
  // from the player viewing their own in-progress week.
  const myOwnPicksMap = new Map([[uid, league.seasonPicks.get(uid) || new Map()]]);
  const myScoredWeek = computeScores(myOwnPicksMap, getGames())[uid]?.weeks?.[weekKey] || { teams: {}, total: 0 };

  const myDecidedTotal = decidedTotalForWeek(myWeekData, gamesForWeek);

  // Other members' still-undecided picks that would put them ahead of the
  // caller's current locked-in total if that team wins — a simple deduped
  // list of team names, matching the "Hate watch: Team 1 / Team 2" sketch
  // (not attributed per-opponent).
  const hateWatchSet = new Set();
  for (const [id, weeksMap] of submittedSeasonPicks(league).entries()) {
    if (id === uid) continue;
    const theirWeekData = weeksMap.get(weekKey);
    if (!theirWeekData) continue;
    const theirDecidedTotal = decidedTotalForWeek(theirWeekData, gamesForWeek);

    for (const pick of theirWeekData.teamsPicked || []) {
      const game = gamesForWeek.find((g) => g.homeTeam.includes(pick.team) || g.awayTeam.includes(pick.team));
      if (!game || game.status === "Completed") continue;
      if (theirDecidedTotal + 10 > myDecidedTotal) hateWatchSet.add(pick.team);
    }
  }

  // How many players (league-wide) picked each team this week, for the top-5
  // "Most Picked Teams" list. Gated the same way as everywhere else that
  // aggregates other members' picks — hidden until they've submitted the
  // whole season — except the caller's own pick always counts, even if they
  // haven't submitted yet, since it's their own week being displayed to them.
  const teamCounts = {};
  for (const [, weeksMap] of submittedSeasonPicks(league).entries()) {
    const theirWeekData = weeksMap.get(weekKey);
    if (!theirWeekData) continue;
    for (const pick of theirWeekData.teamsPicked || []) {
      teamCounts[pick.team] = (teamCounts[pick.team] || 0) + 1;
    }
  }
  if (!league.submissions.get(uid)?.submitted) {
    for (const pick of myWeekData?.teamsPicked || []) {
      teamCounts[pick.team] = (teamCounts[pick.team] || 0) + 1;
    }
  }
  const mostPickedTeams = Object.entries(teamCounts)
    .map(([team, count]) => ({ team, count }))
    .sort((a, b) => b.count - a.count || a.team.localeCompare(b.team))
    .slice(0, 5);

  return {
    week: parseInt(week, 10),
    bonusPick,
    teamsToWatch,
    teams: myScoredWeek.teams,
    total: myScoredWeek.total,
    hateWatch: [...hateWatchSet],
    mostPickedTeams,
  };
}

// GET /api/leagues/:id/my-week?week=N[&parts=basic] — everything My Week
// shows. parts=basic skips the chances (the dashboard asks for those
// separately, below, so your picks can show without waiting on them); the
// v1 dashboard still asks for the whole thing in one go.
router.get("/my-week", requireAuth, requireLeagueMember, (req, res) => {
  const week = req.query.week;
  if (!week) {
    return res.status(400).json({ error: "?week=N is required" });
  }
  const weekKey = `week${week}`;
  const gamesForWeek = getGames().find((g) => g.week === parseInt(week, 10))?.games || [];
  const basics = myWeekBasics(req.league, req.uid, week, weekKey, gamesForWeek);
  if (req.query.parts === "basic") return res.json(basics);
  res.json({ ...basics, ...myWeekChances(req.params.id, req.league, req.uid, weekKey, gamesForWeek) });
});

// GET /api/leagues/:id/my-week/chances?week=N — just the win / top-3
// chances and the rooting guide.
router.get("/my-week/chances", requireAuth, requireLeagueMember, (req, res) => {
  const week = req.query.week;
  if (!week) {
    return res.status(400).json({ error: "?week=N is required" });
  }
  const weekKey = `week${week}`;
  const gamesForWeek = getGames().find((g) => g.week === parseInt(week, 10))?.games || [];
  res.json(myWeekChances(req.params.id, req.league, req.uid, weekKey, gamesForWeek));
});

// GET /api/leagues/:id/seasons — years this league has real pick data for,
// excluding the currently-active season (Hall of Fame is for seasons that
// have actually finished; the active year's live standings live under the
// "This Season" tab instead). Drives the Hall of Fame year picker so it only
// ever offers years the league genuinely existed for.
//
// listDocuments() (not get()) on purpose: a year never gets its own .set() —
// only its picks/submissions subcollections are written, so the year "doc"
// only exists as Firestore's implicit parent of those. listDocuments() still
// returns a reference for it (get() on it would report exists:false), and
// scopes the read to just this league's own season count instead of the old
// collectionGroup("weeks") scan, which read every week, for every user, in
// every league, every time this endpoint was hit.
//
// Cached per league + current season year: the list of finished seasons can
// only change when the season rolls over, which changes the key.
const seasonsCacheKey = (req) => `seasons-${req.params.id}-${store.getSeasonConfig().year}`;
router.get("/seasons", requireAuth, requireLeagueMember, serveCachedOrRateLimit(seasonsCacheKey), async (req, res) => {
  const leagueId = req.params.id;
  const currentYear = String(store.getSeasonConfig().year);

  const yearRefs = await db.collection("leagues").doc(leagueId).collection("seasons").listDocuments();
  const years = yearRefs.map((ref) => ref.id).filter((year) => year !== currentYear);
  years.sort((a, b) => b.localeCompare(a));

  setCached(seasonsCacheKey(req), years);
  res.json(years);
});

// Longest consecutive run of weekly wins anywhere in the season (not just a
// trailing/current streak — for a finished season, the peak is what matters)
// plus weeks-won and win% for the same finished-season view. Separate from
// /stats' per-week logic since /stats' currentStreak is trailing-only,
// appropriate mid-season but not for a season-in-the-books retrospective.
function computeSeasonAwardsPerUser(scores, games) {
  const sortedWeeks = sortedScoredWeeks(scores);
  const resolved = resolveWeekWinners(scores, games);
  const weekWinners = Object.fromEntries(sortedWeeks.map((w) => [w, resolved[w].winners]));

  const perUser = {};
  for (const [uid, data] of Object.entries(scores)) {
    let highestWeek = null;
    for (const [week, weekData] of Object.entries(data.weeks)) {
      if (!highestWeek || weekData.total > highestWeek.total) {
        highestWeek = { week, total: weekData.total };
      }
    }

    const weeksWon = sortedWeeks.filter((w) => weekWinners[w].includes(uid)).length;
    // "Most Ties" counts weeks tied for the top score, before the tiebreak.
    const tiedWeeks = sortedWeeks.filter((w) => resolved[w].topScorers.length > 1 && resolved[w].topScorers.includes(uid)).length;

    let longestStreak = 0;
    let running = 0;
    for (const week of sortedWeeks) {
      if (weekWinners[week].includes(uid)) {
        running++;
        longestStreak = Math.max(longestStreak, running);
      } else {
        running = 0;
      }
    }

    let bonusesWon = 0;
    for (const weekData of Object.values(data.weeks)) {
      for (const teamData of Object.values(weekData.teams)) {
        if (teamData.bonus && teamData.points > 0) bonusesWon++;
      }
    }

    perUser[uid] = {
      highestWeek,
      weeksWon,
      tiedWeeks,
      longestStreak,
      bonusesWon,
    };
  }
  return perUser;
}

// GET /api/leagues/:id/seasons/:year — Hall of Fame awards for a finished season
const awardsCacheKey = (req) => `awards-${req.params.id}-${req.params.year}`;
router.get("/seasons/:year", requireAuth, requireLeagueMember, serveCachedOrRateLimit(awardsCacheKey), async (req, res) => {
  const leagueId = req.params.id;
  const year = req.params.year;
  const league = req.league;

  const seasonSnap = await db.collection("seasons").doc(year).get();
  if (!seasonSnap.exists) {
    return res.status(404).json({ error: "No archived data for that season" });
  }
  const games = seasonSnap.data().games || [];

  // picks/{uid} parent docs are never explicitly written (only their weeks
  // subcollection is — same Firestore "implicit parent" gotcha as store.js).
  // listDocuments() still returns a reference for each uid that has picks
  // here (Firestore includes implicit parents), scoped to just this
  // league+year — the collectionGroup("weeks") scan this replaced read every
  // week, for every user, in every league's every season, on every request,
  // including ones that used to leave/get kicked from this league (their
  // historical picks stay under their old uid regardless of current
  // membership, which the per-uid read below preserves).
  const userRefs = await db
    .collection("leagues")
    .doc(leagueId)
    .collection("seasons")
    .doc(year)
    .collection("picks")
    .listDocuments();

  const leaguePicksMap = new Map();
  await Promise.all(
    userRefs.map(async (userRef) => {
      const weeksSnap = await userRef.collection("weeks").get();
      if (weeksSnap.empty) return;
      const weeksMap = new Map();
      for (const weekDoc of weeksSnap.docs) {
        const d = weekDoc.data();
        weeksMap.set(weekDoc.id, { teamsPicked: d.teamsPicked || [], bonusPick: d.bonusPick ?? null });
      }
      leaguePicksMap.set(userRef.id, weeksMap);
    })
  );

  if (leaguePicksMap.size === 0) {
    return res.status(404).json({ error: "No archived data for that season" });
  }

  const scores = computeScores(leaguePicksMap, games);
  const perUserAwards = computeSeasonAwardsPerUser(scores, games);

  const standings = [];
  for (const [uid, data] of Object.entries(scores)) {
    let displayName = league.members.get(uid)?.displayName;
    if (!displayName) {
      const userSnap = await db.collection("users").doc(uid).get();
      displayName = userSnap.data()?.displayName || "Unknown";
    }
    standings.push({ uid, displayName, overall: data.overall, ...perUserAwards[uid] });
  }
  standings.sort((a, b) => b.overall - a.overall);

  // Each award collects every player tied for the best value, not just
  // whoever happened to sort first — a tie for "most weeks won" is still
  // a shared award, not a coin flip.
  function collectTied(items, getValue) {
    let best = null;
    let winners = [];
    for (const item of items) {
      const value = getValue(item);
      if (value == null) continue;
      if (best === null || value > best) {
        best = value;
        winners = [item];
      } else if (value === best) {
        winners.push(item);
      }
    }
    return { best, winners };
  }

  // Shape: { best, players: [{ name, ...perPlayerExtra }] } — each player
  // carries their own extra fields (e.g. which week) rather than the group
  // sharing one, since tied players don't necessarily share every detail
  // (two players can each have a 91-point "highest week" in different weeks).
  function buildAward(getValue, perPlayerExtra = () => ({})) {
    const { best, winners } = collectTied(standings, getValue);
    if (best == null || !winners.length) return null;
    return { best, players: winners.map((s) => ({ name: s.displayName, ...perPlayerExtra(s) })) };
  }

  const champion = buildAward((s) => s.overall);

  let woodenSpoon = null;
  if (standings.length > 1) {
    const lowest = Math.min(...standings.map((s) => s.overall));
    woodenSpoon = { best: lowest, players: standings.filter((s) => s.overall === lowest).map((s) => ({ name: s.displayName })) };
  }

  const highestScoringWeek = buildAward(
    (s) => s.highestWeek?.total,
    (s) => ({ week: s.highestWeek.week })
  );
  const longestWinStreak = buildAward((s) => s.longestStreak);
  const mostWeeksWon = buildAward((s) => s.weeksWon);
  const mostBonusesWon = buildAward((s) => s.bonusesWon);
  const mostTies = buildAward((s) => s.tiedWeeks);

  const awards = {
    year: parseInt(year, 10),
    champion,
    woodenSpoon,
    highestScoringWeek,
    longestWinStreak,
    mostWeeksWon,
    mostBonusesWon,
    mostTies,
    standings: standings.map(({ uid, displayName, overall }) => ({ uid, displayName, overall })),
  };
  // Never cache the in-progress season — its results are still changing.
  if (year !== String(store.getSeasonConfig().year)) setCached(awardsCacheKey(req), awards);
  res.json(awards);
});

// GET /api/leagues/:id/picks/me
router.get("/picks/me", requireAuth, requireLeagueMember, (req, res) => {
  const picks = store.getUserPicks(req.params.id, req.uid);
  const result = {};
  if (picks) {
    for (const [week, data] of picks.entries()) result[week] = data;
  }
  res.json(result);
});

// PUT /api/leagues/:id/picks/:week — autosave
router.put("/picks/:week", requireAuth, requireOpenSeason, requireLeagueMember, async (req, res) => {
  const { id: leagueId, week } = req.params;
  const { picks, bonus } = req.body;

  if (!Array.isArray(picks) || picks.length > 5) {
    return res.status(400).json({ error: "Max 5 picks" });
  }
  if (bonus && !picks.some((p) => p.team === bonus)) {
    return res.status(400).json({ error: "Bonus pick must be one of the selected teams" });
  }
  if (store.getSubmission(leagueId, req.uid)?.submitted) {
    return res.status(403).json({ error: "Picks already submitted for this season" });
  }

  const year = store.getSeasonConfig().year;
  const weekKey = `week${week}`;
  const weekData = { teamsPicked: picks, bonusPick: bonus || null, updatedAt: new Date() };

  await db
    .collection("leagues")
    .doc(leagueId)
    .collection("seasons")
    .doc(String(year))
    .collection("picks")
    .doc(req.uid)
    .collection("weeks")
    .doc(weekKey)
    .set(weekData, { merge: true });

  store.setWeekPicksInMemory(leagueId, req.uid, weekKey, weekData);

  res.json({ ok: true });
});

// POST /api/leagues/:id/picks/submit
router.post("/picks/submit", requireAuth, requireOpenSeason, requireLeagueMember, async (req, res) => {
  const leagueId = req.params.id;
  const picks = store.getUserPicks(leagueId, req.uid) || new Map();

  const missingWeeks = [];
  const bonusTeams = new Map(); // team -> week, to catch reuse across the season

  for (let w = 1; w <= TOTAL_WEEKS; w++) {
    const weekKey = `week${w}`;
    const weekData = picks.get(weekKey);
    if (!weekData || (weekData.teamsPicked || []).length !== 5 || !weekData.bonusPick) {
      missingWeeks.push(w);
      continue;
    }
    if (bonusTeams.has(weekData.bonusPick)) {
      return res.status(400).json({
        error: `Bonus team "${weekData.bonusPick}" is used in both week ${bonusTeams.get(weekData.bonusPick)} and week ${w}`,
      });
    }
    bonusTeams.set(weekData.bonusPick, w);
  }

  if (missingWeeks.length) {
    return res.status(400).json({ error: `Incomplete weeks: ${missingWeeks.join(", ")}` });
  }

  const year = store.getSeasonConfig().year;
  const submissionData = { submitted: true, submittedAt: new Date() };

  await db
    .collection("leagues")
    .doc(leagueId)
    .collection("seasons")
    .doc(String(year))
    .collection("submissions")
    .doc(req.uid)
    .set(submissionData, { merge: true });

  store.setSubmissionInMemory(leagueId, req.uid, submissionData);

  res.json({ ok: true });
});

export default router;

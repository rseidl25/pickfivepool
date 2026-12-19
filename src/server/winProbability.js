// "Chance to win the week" — exact enumeration, not Monte Carlo sampling,
// weighted by a per-game win-probability estimate.
//
// A not-yet-started game is weighted by the actual DraftKings moneyline ESPN's
// scoreboard endpoint returns alongside the score/clock it's already polling
// (see mapGames.js's parseMoneyline) — real market odds, not a coin flip,
// falling back to 50/50 only if a book hasn't posted a line yet. Once a game
// is actually in progress, scoreDiffToWinProb() below takes over instead,
// using the live score + time remaining — this is what makes a team you
// picked currently losing nudge your % down mid-game, the same way a fantasy
// platform's live projection moves as games play out. ESPN's scoreboard
// endpoint doesn't expose its own modeled *live* win probability through this
// app's poller (that lives on a separate, heavier endpoint), so the
// in-progress estimate is self-computed from score margin + time remaining,
// not a sportsbook-grade model — see scoreDiffToWinProb's comment for the
// specifics and honest limitations (no possession/timeouts/etc.).
//
// Enumerating every combination of the k still-undecided games (instead of
// sampling a fixed number of random trials) makes the result exact under
// whatever per-game probabilities were used and, crucially, deterministic:
// the same picks + the same score/clock state always produce the same
// percentage, so it doesn't drift on every page refresh with nothing
// having actually changed — it only moves when a score or the clock
// actually does. A game nobody has as their bonus pick still only has 2
// possible states (win/lose), same as a plain 2^k bitmask always did; a
// game where someone's live bonus pick lives has a few more (see
// buildGameStates) since that side's actual score, not just win/lose, now
// matters for a correct-bonus payout — the combination count grows with
// how many *distinct games* are anyone's bonus pick, not with the number
// of players, so it stays cheap even in a large league.
//
// Scoring note: a correct pick — bonus or not — on an already-completed
// game uses its real, exact scored value (10 + actual score for the bonus
// team, via the same rule as scoring.js). A non-bonus pick always scores a
// flat 10 regardless of margin — that's the game's actual rule, not an
// approximation, so there's nothing to simulate there. A correct bonus pick
// on a still-undecided game is the one genuinely simulated piece: instead
// of a single flat point estimate, its payout is drawn from a small set of
// discrete score buckets around the market's implied score (see
// BONUS_SCORE_BUCKETS) — capturing that a real final score has real spread
// around its expected value, which specifically matters here since "who
// wins the week" is a question about tails, not medians.

const REGULATION_SECONDS = 4 * 15 * 60; // 4 quarters, 15 min each
// How fast the win probability swings toward the leader as the score
// margin grows — hand-tuned, not fit to real data: a 7-point lead early in
// the game reads as ~64%, the same 7-point lead inside the final couple of
// minutes reads as ~90%+. Lower = swingier, higher = more conservative.
const MARGIN_SENSITIVITY = 12;
// Never fully certain before the real final whistle — leaves room for a
// comeback and avoids a discouraging/misleading flat 0% or 100% mid-game.
const MIN_LIVE_PROB = 0.02;
const MAX_LIVE_PROB = 0.98;

function isGameDecided(game) {
  return game.status === "Completed";
}

function actualWinner(game) {
  if (game.homeScore === game.awayScore) return null; // tie, nobody "wins"
  return game.homeScore > game.awayScore ? game.homeTeam : game.awayTeam;
}

function findGame(gamesForWeek, team) {
  return gamesForWeek.find((g) => g.homeTeam.includes(team) || g.awayTeam.includes(team));
}

// American odds ("-162" / "+136", already parsed to a number by mapGames.js)
// -> implied win probability. Negative = favorite (risk $|odds| to win $100),
// positive = underdog (risk $100 to win $odds).
function moneylineToProb(odds) {
  return odds < 0 ? -odds / (-odds + 100) : 100 / (odds + 100);
}

// The book's actual pre-game line for a game that hasn't kicked off yet, with
// the vig removed: moneylineToProb() on each side alone sums to > 1 (that gap
// is the book's cut), so normalizing home/(home+away) rescales back to a true
// probability pair. Falls back to a flat 50/50 if a book hasn't posted odds
// for this game yet.
function preGameWinProb(game) {
  if (game.homeMoneyline == null || game.awayMoneyline == null) return 0.5;
  const home = moneylineToProb(game.homeMoneyline);
  const away = moneylineToProb(game.awayMoneyline);
  return home / (home + away);
}

// Inverse of the logistic function — converts a probability back to the
// log-odds ("z") scale so it can be added to the score-margin term below.
function logit(p) {
  const clamped = Math.min(MAX_LIVE_PROB, Math.max(MIN_LIVE_PROB, p));
  return Math.log(clamped / (1 - clamped));
}

// Home team's win probability for a still-undecided game: the market's
// pre-game line if it hasn't kicked off yet. Once live, anchors the logistic
// curve at that same pre-game line (as a log-odds offset) instead of a flat
// 50/50, so the % doesn't jump the instant kickoff happens — a 72% pre-game
// favorite is still ~72% at 0-0 in the first minute, then the score term
// (which grows as fractionRemaining shrinks) increasingly overrides that
// prior as the game actually tells you something a static line couldn't.
export function scoreDiffToWinProb(game) {
  const preGameProb = preGameWinProb(game);
  if (game.status !== "In Progress" || game.period == null || game.clockSeconds == null) {
    return preGameProb;
  }

  const secondsIntoPeriod = 15 * 60 - game.clockSeconds;
  const secondsElapsed = Math.min(REGULATION_SECONDS, (game.period - 1) * 15 * 60 + secondsIntoPeriod);
  const fractionRemaining = Math.max(0.01, 1 - secondsElapsed / REGULATION_SECONDS);

  const scoreDiff = game.homeScore - game.awayScore;
  const z = logit(preGameProb) + scoreDiff / (MARGIN_SENSITIVITY * Math.sqrt(fractionRemaining));
  const raw = 1 / (1 + Math.exp(-z));

  return Math.min(MAX_LIVE_PROB, Math.max(MIN_LIVE_PROB, raw));
}

// A team's expected final score implied by the closing spread + total —
// same market data moneylineToProb already reads, just the other two
// numbers off the same line. Standard split: favorite's implied score is
// half the total plus half the (positive) margin. Returns null if this
// book hasn't posted a spread/total yet (same gap moneylineToProb can hit).
function impliedTeamScore(game, isHomeTeam) {
  if (game.spread == null || game.overUnder == null) return null;
  const homeImplied = (game.overUnder - game.spread) / 2;
  const awayImplied = (game.overUnder + game.spread) / 2;
  return isHomeTeam ? homeImplied : awayImplied;
}

// A single implied score is still just a guess at the mean — real NFL
// final scores land all over the place around that number, and "who wins
// the week" is inherently a tail-outcome question, not a median one.
// Discretizing into a few buckets around the implied score (instead of one
// flat point estimate) captures that spread while staying an exact,
// deterministic enumeration — no random sampling. Offsets are the 25th/75th
// percentile points of a normal curve (z = ±0.6745) at a hand-picked
// spread-of-outcomes of 10 points (roughly the real spread NFL team scores
// show around their expected value) — probably not fittable more precisely
// than that without real historical score-distribution data, but "some
// spread" beats "none" for a question about which tail you land in.
const BONUS_SCORE_BUCKETS = [
  { offset: -7, weight: 0.25 },
  { offset: 0, weight: 0.5 },
  { offset: 7, weight: 0.25 },
];

// Splits a player's picks into a fixed points total from already-decided
// games plus a list of "swing" picks whose outcome depends on one of the
// still-undecided games — so the per-outcome enumeration below only has to
// do this cheap lookup work once per player, not once per outcome. Bonus
// scoring for a still-undecided game is resolved later, per-outcome, by
// buildGameStates — it's a property of the *game* (shared by anyone who
// picked that team as their bonus), not something to precompute per player.
function splitPicks(picks, gamesForWeek, undecidedGameIndex) {
  let decidedTotal = 0;
  const swingPicks = [];

  for (const pick of picks.teamsPicked || []) {
    const game = findGame(gamesForWeek, pick.team);
    if (!game) continue;

    if (isGameDecided(game)) {
      const winner = actualWinner(game);
      if (winner && winner.includes(pick.team)) {
        const isBonus = pick.team === picks.bonusPick;
        const actualScore = game.homeTeam.includes(pick.team) ? game.homeScore : game.awayScore;
        decidedTotal += isBonus ? 10 + actualScore : 10;
      }
    } else {
      const isHomeTeamPick = game.homeTeam.includes(pick.team);
      const isBonus = pick.team === picks.bonusPick;
      swingPicks.push({ gameIdx: undecidedGameIndex.get(game), isHomeTeamPick, isBonus });
    }
  }

  return { decidedTotal, swingPicks };
}

// One side's (home or away) possible resolutions when it wins, given its
// bonus "mode": "none" (nobody's bonus pick — a single state, bonusPoints
// never read), "point" (someone else's live bonus pick — the point-estimate
// fix from earlier, one state worth 10 + the implied score), or "bucketed"
// (the caller's own live bonus pick — several discrete states spread around
// that same implied score instead of collapsing to one number).
function bonusStatesForSide(game, isHomeTeam, winProb, mode) {
  if (mode === "none") return [{ prob: winProb, bonusPoints: null }];
  const implied = impliedTeamScore(game, isHomeTeam);
  if (mode === "point" || implied == null) {
    return [{ prob: winProb, bonusPoints: implied != null ? 10 + Math.round(implied) : 10 }];
  }
  return BONUS_SCORE_BUCKETS.map((b) => ({ prob: winProb * b.weight, bonusPoints: 10 + Math.round(implied + b.offset) }));
}

// One undecided game's possible resolutions, as a small list of mutually
// exclusive {homeWon, prob, bonusPoints} states summing to 1 — 2 states
// (plain win/lose) for a game where neither side is bucket-mode, expanding
// only for whichever side is the caller's own live bonus pick.
function buildGameStates(game, homeWinProb, homeMode, awayMode) {
  const homeStates = bonusStatesForSide(game, true, homeWinProb, homeMode).map((s) => ({ homeWon: true, prob: s.prob, bonusPoints: s.bonusPoints }));
  const awayStates = bonusStatesForSide(game, false, 1 - homeWinProb, awayMode).map((s) => ({ homeWon: false, prob: s.prob, bonusPoints: s.bonusPoints }));
  return [...homeStates, ...awayStates];
}

// Enumeration core for simulateWeekChances — walks every combination of the
// week's still-undecided games once (mixed-radix, not a plain 2^k bitmask,
// since a game where somebody's bonus pick lives has more than 2 possible
// states — see buildGameStates) and returns the probability-weighted share
// in which the caller finishes with the most points (outright win), plus
// the share in which they finish in a top-3 (competition-ranked, ties share
// a rank) position — both computed from the same single pass over every
// combination rather than running the enumeration twice.
//
// Rooting guide: the same pass also records, per undecided game, the
// probability-weighted win chance and expected SEASON leaderboard position
// (priorOverall[uid] + this week's total, competition-ranked) split by which
// side won that game — so "how much does this game matter to me, and who do
// I want to win it" falls out of the existing enumeration with no extra runs.
function enumerateOutcomes(leagueSeasonPicks, gamesForWeek, week, callerUid, priorOverall = null) {
  const undecidedGames = gamesForWeek.filter((g) => !isGameDecided(g));
  const undecidedGameIndex = new Map(undecidedGames.map((g, i) => [g, i]));
  const homeWinProbs = undecidedGames.map(scoreDiffToWinProb);

  const players = [];
  for (const [uid, weeksMap] of leagueSeasonPicks.entries()) {
    const weekData = weeksMap.get(week);
    if (!weekData) continue;
    players.push({ uid, ...splitPicks(weekData, gamesForWeek, undecidedGameIndex) });
  }

  if (players.length === 0) {
    return { callerWinProbability: 0, callerTop3Probability: 0, totalOutcomes: 1 << undecidedGames.length, winningOutcomes: 0, rootingGuide: null };
  }
  const callerIdx = players.findIndex((p) => p.uid === callerUid);
  const callerPlaying = callerIdx >= 0;
  const trackGuide = priorOverall != null && callerPlaying;
  const prior = players.map((p) => priorOverall?.[p.uid] ?? 0);
  const n = undecidedGames.length;

  // Bucket only the *caller's own* live bonus pick, not everyone's — an
  // earlier version bucketed every player's bonus game and measured ~4s for
  // a single request on real league data (bucket states compound
  // multiplicatively across every distinct bonus-relevant game, and this
  // app runs on a Raspberry Pi, not a server). The caller's own bonus
  // uncertainty is also the dominant piece of "how sure am I about my own
  // outcome" anyway; everyone else's still uses the point-estimate fix
  // ("point" mode) rather than collapsing all the way back to a flat 10.
  // This keeps the combination count at essentially the same order of
  // magnitude as the original plain-2^k version (one game gets a few extra
  // states instead of 2, nothing else changes) regardless of how many other
  // players also have a live bonus pick.
  const homeMode = new Array(n).fill("none");
  const awayMode = new Array(n).fill("none");
  for (const player of players) {
    const isCaller = player.uid === callerUid;
    for (const sp of player.swingPicks) {
      if (!sp.isBonus) continue;
      const modes = sp.isHomeTeamPick ? homeMode : awayMode;
      // "bucketed" wins over "point" if somehow both apply to the same side
      // (can't happen in practice — that would mean the caller and someone
      // else both have the same team as their bonus, in which case they'd
      // already share "bucketed" — kept as a max() for clarity/safety).
      if (isCaller) modes[sp.gameIdx] = "bucketed";
      else if (modes[sp.gameIdx] === "none") modes[sp.gameIdx] = "point";
    }
  }

  const gameStates = undecidedGames.map((game, i) => buildGameStates(game, homeWinProbs[i], homeMode[i], awayMode[i]));
  const stateCounts = gameStates.map((s) => s.length);
  const totalOutcomes = stateCounts.reduce((a, b) => a * b, 1);
  const stateProb = gameStates.map((states) => Float64Array.from(states, (s) => s.prob));
  const stateHome = gameStates.map((states) => states.map((s) => s.homeWon));

  // Speed (this runs on a Raspberry Pi, once per My Week load and once per
  // player for League Stats): the walk below is an odometer over the games'
  // states — game 0 ticks every step, game 1 every time game 0 wraps, and so
  // on — so from one combination to the next usually only one game changes.
  // Instead of rebuilding every player's total from scratch each time, it
  // adjusts only the players with a pick riding on the games that changed
  // (`affected` / `contrib` below). Same combinations, same weights, same
  // results as decoding each combination independently — just less work.
  //
  // affected[i]: players with a still-undecided pick on game i.
  // contrib[i][s][k]: points affected[i][k] gets from game i in state s.
  const affected = [];
  const contrib = [];
  for (let i = 0; i < n; i++) {
    const idxs = [];
    players.forEach((p, idx) => { if (p.swingPicks.some((sp) => sp.gameIdx === i)) idxs.push(idx); });
    affected.push(Int32Array.from(idxs));
    contrib.push(gameStates[i].map((state) => Float64Array.from(idxs, (idx) => {
      let pts = 0;
      for (const sp of players[idx].swingPicks) {
        if (sp.gameIdx !== i || state.homeWon !== sp.isHomeTeamPick) continue;
        pts += sp.isBonus ? state.bonusPoints : 10;
      }
      return pts;
    })));
  }

  // Every player's total with every game in its first state.
  const totals = Float64Array.from(players, (p) => p.decidedTotal);
  for (let i = 0; i < n; i++) {
    const a = affected[i];
    const c = contrib[i][0];
    for (let k = 0; k < a.length; k++) totals[a[k]] += c[k];
  }

  // Competition ranking (1224) — tied players share the rank they're tied
  // for, same rule used everywhere else scores are ranked in this app
  // (leaderboard, "T-4th of 16 players", etc.): rank = 1 + however many
  // *distinct* totals beat the caller's. Totals are whole numbers (10 per
  // pick, 10 + a whole score for a bonus), so distinct values are counted in
  // one pass by stamping "seen in this combination" at each total's index,
  // rather than searching a list of seen values for every player. Falls back
  // to that list search if a total ever weren't a small whole number.
  const best = Float64Array.from(players, (p) => p.decidedTotal);
  for (let i = 0; i < n; i++) {
    const a = affected[i];
    for (let k = 0; k < a.length; k++) {
      let m = 0;
      for (const c of contrib[i]) m = Math.max(m, c[k]);
      best[a[k]] += m;
    }
  }
  const values = [...players.map((p) => p.decidedTotal), ...prior, ...contrib.flatMap((states) => states.flatMap((c) => [...c]))];
  const weekMax = Math.max(0, ...best);
  const overallMax = Math.max(0, ...best.map((b, idx) => b + prior[idx]));
  const useStamps = values.every((v) => Number.isInteger(v) && v >= 0) && overallMax <= 1e6;
  const weekStamp = useStamps ? new Int32Array(weekMax + 1) : null;
  const overallStamp = useStamps && trackGuide ? new Int32Array(overallMax + 1) : null;
  const seen = [];
  let stampId = 0;

  // Rooting guide, per undecided game i: P(home won), P(caller wins week AND
  // home won), E[caller's season rank * 1{home won}] — plus the unconditional
  // E[rank]. Each combination's share is added once to level 0; when game i
  // changes state, the run of combinations it just spent in its old state is
  // credited to that state (if it was a home win) and passed up to level
  // i + 1 — exactly the per-game sums, without looping over every game for
  // every combination.
  const pHome = new Float64Array(n);
  const pWinAndHome = new Float64Array(n);
  const eRankAndHome = new Float64Array(n);
  const accP = new Float64Array(n + 1);
  const accR = new Float64Array(n + 1);
  const accW = new Float64Array(n + 1);
  let eRank = 0;

  // top[i] = product of the current state probabilities of games i..n-1, so
  // top[0] is this combination's probability; after a step only the games
  // that changed (and those below them) need re-multiplying.
  const digit = new Int32Array(n);
  const top = new Float64Array(n + 1);
  top[n] = 1;
  for (let i = n - 1; i >= 0; i--) top[i] = stateProb[i][0] * top[i + 1];

  let callerWinProbability = 0;
  let callerTop3Probability = 0;
  let winningOutcomes = 0;
  const playerCount = players.length;

  for (;;) {
    const comboProbability = top[0];
    if (comboProbability !== 0) {
      const callerTotal = callerPlaying ? totals[callerIdx] : 0;
      let higher = 0;
      if (useStamps) {
        stampId++;
        for (let idx = 0; idx < playerCount; idx++) {
          const t = totals[idx];
          if (t > callerTotal && weekStamp[t] !== stampId) { weekStamp[t] = stampId; higher++; }
        }
      } else {
        seen.length = 0;
        for (let idx = 0; idx < playerCount; idx++) {
          const t = totals[idx];
          if (t > callerTotal && !seen.includes(t)) seen.push(t);
        }
        higher = seen.length;
      }
      const callerRank = higher + 1;

      if (callerRank === 1) {
        callerWinProbability += comboProbability;
        winningOutcomes++;
      }
      if (callerRank <= 3) {
        callerTop3Probability += comboProbability;
      }

      if (trackGuide) {
        const callerOverall = prior[callerIdx] + totals[callerIdx];
        let higherOverall = 0;
        if (useStamps) {
          for (let idx = 0; idx < playerCount; idx++) {
            const t = prior[idx] + totals[idx];
            if (t > callerOverall && overallStamp[t] !== stampId) { overallStamp[t] = stampId; higherOverall++; }
          }
        } else {
          seen.length = 0;
          for (let idx = 0; idx < playerCount; idx++) {
            const t = prior[idx] + totals[idx];
            if (t > callerOverall && !seen.includes(t)) seen.push(t);
          }
          higherOverall = seen.length;
        }
        const overallRank = higherOverall + 1;
        eRank += comboProbability * overallRank;
        accP[0] += comboProbability;
        accR[0] += comboProbability * overallRank;
        if (callerRank === 1) accW[0] += comboProbability;
      }
    }

    // Next combination: tick game 0; carry into the next game whenever one
    // wraps back to its first state.
    let i = 0;
    for (; i < n; i++) {
      if (trackGuide) {
        if (stateHome[i][digit[i]]) {
          pHome[i] += accP[i];
          eRankAndHome[i] += accR[i];
          pWinAndHome[i] += accW[i];
        }
        accP[i + 1] += accP[i];
        accR[i + 1] += accR[i];
        accW[i + 1] += accW[i];
        accP[i] = 0;
        accR[i] = 0;
        accW[i] = 0;
      }
      const from = digit[i];
      const to = from + 1 === stateCounts[i] ? 0 : from + 1;
      digit[i] = to;
      const a = affected[i];
      const cFrom = contrib[i][from];
      const cTo = contrib[i][to];
      for (let k = 0; k < a.length; k++) totals[a[k]] += cTo[k] - cFrom[k];
      if (to !== 0) break;
    }
    if (i === n) break; // every game wrapped: all combinations visited
    for (let j = i; j >= 0; j--) top[j] = stateProb[j][digit[j]] * top[j + 1];
  }

  let rootingGuide = null;
  if (trackGuide) {
    rootingGuide = undecidedGames.map((game, i) => {
      // Conditional = P(X and side won) / P(side won); the away-side share is
      // the unconditional total minus the home-side share.
      const pH = pHome[i];
      const pA = 1 - pH;
      const hasH = pH > 1e-12;
      const hasA = pA > 1e-12;
      return {
        homeTeam: game.homeTeam,
        awayTeam: game.awayTeam,
        status: game.status,
        homeWinProb: pH,
        winIfHome: hasH ? pWinAndHome[i] / pH : null,
        winIfAway: hasA ? (callerWinProbability - pWinAndHome[i]) / pA : null,
        rankIfHome: hasH ? eRankAndHome[i] / pH : null,
        rankIfAway: hasA ? (eRank - eRankAndHome[i]) / pA : null,
      };
    });
  }

  return { callerWinProbability, callerTop3Probability, totalOutcomes, winningOutcomes, rootingGuide, expectedRank: trackGuide ? eRank : null };
}

// A plain Math.round(x*100) reads "0%" identically whether a player is
// mathematically eliminated or just has a genuine, small-but-real shot
// (e.g. 0.6% rounds to "0" too) — those are very different situations to
// see on your own screen. Below 1e-9 is floating-point noise from summing
// thousands of probability-weighted terms, not a real signal, so that
// still reports as a flat "0"; anything above that but under 1% reports as
// "<1" instead of rounding away to a falsely-absolute zero.
function formatChancePct(probability) {
  const pct = probability * 100;
  if (pct < 1e-9) return "0";
  if (pct < 1) return "<1";
  return String(Math.round(pct));
}

/**
 * @param leagueSeasonPicks Map<uid, Map<week, {teamsPicked, bonusPick}>> — the whole league's picks
 * @param gamesForWeek this week's games from the poller
 * @param week e.g. "week3"
 * @param callerUid whose chances we want
 * @returns { winChancePct, top3ChancePct } both strings ("0"-"100" or "<1")
 * — outright-win chance alone reads as needlessly bleak early in a week (a
 * single already-decided game — e.g. someone else's bonus pick — can crater
 * it to single digits before the caller's own games have even kicked off),
 * so top3ChancePct is shown alongside it as a steadier, still-honest read
 * on how someone's actually doing.
 */
export function simulateWeekChances(leagueSeasonPicks, gamesForWeek, week, callerUid, priorOverall = null) {
  const { callerWinProbability, callerTop3Probability, rootingGuide, expectedRank } =
    enumerateOutcomes(leagueSeasonPicks, gamesForWeek, week, callerUid, priorOverall);
  return {
    winChancePct: formatChancePct(callerWinProbability),
    top3ChancePct: formatChancePct(callerTop3Probability),
    winProbability: callerWinProbability,
    expectedRank,
    rootingGuide,
  };
}


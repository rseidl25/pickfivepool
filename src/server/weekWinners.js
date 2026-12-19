// Weekly-winner rules shared by the in-season /stats and Hall of Fame routes
// (routes/leaguePicks.js). Kept in its own module, free of Firebase imports,
// so the tiebreak logic can be exercised with plain data.

const TOTAL_WEEKS = 18;

const weekNum = (weekKey) => parseInt(weekKey.replace("week", ""), 10);

// Weeks that appear in anyone's scores, in week order.
export function sortedScoredWeeks(scores) {
  const allWeeks = new Set();
  for (const data of Object.values(scores)) {
    Object.keys(data.weeks).forEach((w) => allWeeks.add(w));
  }
  return [...allWeeks].sort((a, b) => weekNum(a) - weekNum(b));
}

// A week is final once it has games and every one of them is Completed.
export function isWeekComplete(games, n) {
  const weekGames = games.find((g) => g.week === n)?.games || [];
  return weekGames.length > 0 && weekGames.every((g) => g.status === "Completed");
}

// Per week: `topScorers` = everyone tied for the highest total (an all-zero
// week has none), and `winners` = the single weekly winner after tiebreaks.
// League rule — only one winner per week. A tie goes to whichever tied
// player scores higher the FOLLOWING week; still tied, it cascades to the
// week after, and so on. Ties that run out of weeks (incl. any Week 18 tie)
// go to the higher season total. A tiebreak week that isn't final yet leaves
// the tied week undecided (winners: []) so credit never flip-flops mid-week.
// `winners` is an array only for the vanishing edge case of players tied on
// every remaining week AND on season total — then they share it.
export function resolveWeekWinners(scores, games) {
  const weeks = sortedScoredWeeks(scores);
  const weekTotal = (uid, n) => scores[uid]?.weeks[`week${n}`]?.total ?? 0;
  const keepHighest = (uids, getValue) => {
    const best = Math.max(...uids.map(getValue));
    return uids.filter((uid) => getValue(uid) === best);
  };

  const result = {};
  for (const week of weeks) {
    let maxTotal = 0;
    let topScorers = [];
    for (const [uid, data] of Object.entries(scores)) {
      const total = data.weeks[week]?.total ?? 0;
      if (total > maxTotal) {
        maxTotal = total;
        topScorers = [uid];
      } else if (total === maxTotal && total > 0) {
        topScorers.push(uid);
      }
    }

    let winners = topScorers;
    for (let n = weekNum(week) + 1; winners.length > 1; n++) {
      if (n > TOTAL_WEEKS) {
        winners = keepHighest(winners, (uid) => scores[uid]?.overall ?? 0);
        break;
      }
      if (!isWeekComplete(games, n)) {
        winners = [];
        break;
      }
      winners = keepHighest(winners, (uid) => weekTotal(uid, n));
    }
    result[week] = { topScorers, winners };
  }
  return result;
}

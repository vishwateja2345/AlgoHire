import { explainChange } from '@ph/domain';
import type { Marking, StatsJson } from '@ph/domain';
import type { Explain } from '@ph/contracts';

/** Statistics of a normalisation run as stored on it (marks, not hundredths). */
export interface RunStats {
  overall: StatsJson;
  shifts: Record<string, StatsJson>;
}

export interface MarkSide {
  keyVersion: number;
  specVersion: number;
  rawX100: number;
  normalisedX100: number;
  /** revision of the sheet (its responses + image) the mark was computed from */
  sheetRev: number;
  stats: RunStats;
}

/**
 * "Why did my marks change?" for one candidate between two normalisation runs, as carried by marks.published.
 *
 *  - reasons: the key changes (answer changed / alternate accepted / dropped) that moved THIS candidate's raw
 *    marks; their deltas sum exactly to rawDeltaX100 (same responses, same marking).
 *  - normalisation: how the shift's and the overall mean/SD moved (null when none of them did).
 *  - null when there is nothing to compare: no previous mark, or the sheet itself was re-read in between (then
 *    the difference is not about the key; the trace shows the new image instead).
 */
export function buildExplain(a: {
  shift: number;
  responses: string;
  marking: Marking;
  cur: MarkSide;
  prev: MarkSide | null;
  keyAt: (version: number) => readonly string[] | undefined;
}): Explain | null {
  const { cur, prev } = a;
  if (!prev || prev.sheetRev !== cur.sheetRev) return null;
  const prevKey = a.keyAt(prev.keyVersion);
  const curKey = a.keyAt(cur.keyVersion);
  if (!prevKey || !curKey || prevKey.length !== curKey.length) return null;
  const reasons = explainChange(a.responses, prevKey, curKey, a.marking);
  const ps = prev.stats.shifts[String(a.shift)];
  const cs = cur.stats.shifts[String(a.shift)];
  let normalisation: Explain['normalisation'] = null;
  if (ps && cs) {
    const moved = ps.mean !== cs.mean || ps.sd !== cs.sd || prev.stats.overall.mean !== cur.stats.overall.mean || prev.stats.overall.sd !== cur.stats.overall.sd;
    if (moved) {
      normalisation = {
        shift: a.shift,
        prevShiftMean: ps.mean,
        prevShiftSd: ps.sd,
        shiftMean: cs.mean,
        shiftSd: cs.sd,
        prevOverallMean: prev.stats.overall.mean,
        prevOverallSd: prev.stats.overall.sd,
        overallMean: cur.stats.overall.mean,
        overallSd: cur.stats.overall.sd,
      };
    }
  }
  return {
    prev: { keyVersion: prev.keyVersion, specVersion: prev.specVersion, rawX100: prev.rawX100, normalisedX100: prev.normalisedX100 },
    rawDeltaX100: cur.rawX100 - prev.rawX100,
    normalisedDeltaX100: cur.normalisedX100 - prev.normalisedX100,
    reasons,
    normalisation,
  };
}

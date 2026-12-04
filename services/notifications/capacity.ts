import { createHash } from 'node:crypto';

/*
 * ============================================================================================================
 *  THE CONFLICT THIS FILE RESOLVES  (written for the coordinator to quote)
 * ============================================================================================================
 *  Requirement (IT cell): ~9 lakh candidates must be told their result WITHIN 30 MINUTES of publication.
 *  Fact (IT cell): the SMS vendor accepts 100 messages a second and silently drops ~2%. WhatsApp is more reliable
 *  but costs more (Rs 0.55 vs Rs 0.18 per message) and its delivery receipts arrive late.
 *
 *  The arithmetic does not close:   100 msg/s  x  1,800 s  =  180,000 SMS in 30 minutes  =  20% of 9,00,000.
 *  Sending everything by SMS takes 9,00,000 / 100 = 9,000 s = 2.5 HOURS.
 *
 *  Options considered
 *    (a) accept 2.5 hours      -> violates the stated 30-minute requirement; 80% of candidates wait two extra hours
 *                                 on the busiest hour of the whole exam.
 *    (b) buy more SMS capacity -> not available (vendor contract fixed at 100/s).
 *    (c) split the audience across channels by CAPACITY, so the cheap channel is used as far as it can go inside the
 *        window and the expensive one only for the rest.
 *
 *  DECISION: (c). The capacity planner gives every campaign target a PRIMARY channel:
 *      - SMS      for the first  floor(smsRatePerSec x windowSeconds x 0.9)  targets  (default 100 x 1800 x 0.9 = 162,000)
 *      - WHATSAPP for all the others                                                   (default 738,000 of 9,00,000)
 *    in a STABLE order (md5(candidateId), then candidateId) so a re-run, a replica or a retry of the planner makes the
 *    identical assignment. Both lanes then run in parallel and finish inside the window:
 *      SMS lane      162,000 / 100 per s = 1,620 s   (bucket runs at 95/s => ~1,705 s, still < 1,800 s)
 *      WhatsApp lane 738,000 / 500 per s = 1,476 s
 *    The 0.9 factor is the safety margin: 10% of every lane's window capacity stays free for FALLBACKS (SMS drops
 *    ~2% = ~3,240 messages; they escalate to WhatsApp, whose lane has 900,000 - 738,000 = 162,000 spare slots) and for
 *    jitter. Nobody is ever escalated BACK onto a channel already used (see ladder.ts).
 *
 *  COST TRADE-OFF (reported by GET /campaigns/:id, prices are configuration, in paise):
 *      all-SMS (2.5 h)            9,00,000 x 18  = Rs 1,62,000
 *      the plan above (30 min)    162,000 x 18 + 738,000 x 55 = Rs 29,160 + Rs 4,05,900 = Rs 4,35,060
 *      all-WhatsApp (30 min)      9,00,000 x 55  = Rs 4,95,000
 *    i.e. the split costs ~Rs 2.7 lakh more than SMS-only, but it is the cheapest way to honour the 30-minute promise,
 *    and Rs 60,000 cheaper than WhatsApp-only. Whoever owns the budget can instead pick option (a) by passing a larger
 *    `windowSeconds` to POST /campaigns: the planner then moves more targets to SMS (window 9,000 s => all SMS).
 *
 *  INFEASIBLE WINDOWS: if even after filling the SMS share the remainder exceeds what WhatsApp can carry inside the
 *  window (waPlanned > waRate x window x 0.9) the plan says `feasible: false` with the minimum window that would work,
 *  and an ops.alert (warning) is raised. The campaign still runs (best effort, SMS share first), it just finishes late.
 *
 *  KNOWN TAIL (honest limit): a message silently dropped at the very END of the SMS lane (~1,705 s) is only noticed
 *  `smsReceiptTimeoutSec` later (default 120 s) and goes out on WhatsApp at ~1,830 s, i.e. up to ~30 s past the window for
 *  the last few of the ~3,240 expected drops. A campaign that must hold the 30 minutes strictly shrinks the time-out
 *  (POST /campaigns {smsReceiptTimeoutSec: 60} makes the tail ~1,765 s). The plan itself follows the brief's formula.
 * ============================================================================================================
 */

export type PlanChannel = 'SMS' | 'WHATSAPP';

/** Share of a lane's raw window capacity the plan relies on; the rest is headroom for fallbacks and jitter. */
export const CAPACITY_SAFETY = 0.9;

export interface CapacityInput {
  targets: number;
  windowSeconds: number;
  smsRatePerSec: number;
  waRatePerSec: number;
  smsPricePaise: number;
  waPricePaise: number;
  /** override of CAPACITY_SAFETY (tests) */
  safety?: number;
}

export interface CapacityPlan {
  targets: number;
  windowSeconds: number;
  smsRatePerSec: number;
  waRatePerSec: number;
  safety: number;
  /** raw messages a lane can carry in the window */
  smsCapacity: number;
  waCapacity: number;
  /** messages a lane is PLANNED to carry at most (capacity x safety) */
  smsShare: number;
  waShare: number;
  smsPlanned: number;
  waPlanned: number;
  /** unused raw capacity per lane = the budget for fallbacks / re-sends */
  smsHeadroom: number;
  waHeadroom: number;
  smsSeconds: number;
  waSeconds: number;
  finishSeconds: number;
  feasible: boolean;
  /** window (s) that would make the plan feasible with both lanes at their planned share */
  minimumWindowSeconds: number;
  /** option (a): time everything would take on SMS alone */
  allSmsSeconds: number;
  /** targets that cannot be delivered inside the window even with both lanes full (0 when feasible) */
  overflow: number;
  cost: { smsPaise: number; waPaise: number; totalPaise: number; allSmsPaise: number; allWaPaise: number; savingVsAllWaPaise: number };
  notes: string[];
}

export function planCapacity(i: CapacityInput): CapacityPlan {
  const safety = i.safety ?? CAPACITY_SAFETY;
  const targets = Math.max(0, Math.floor(i.targets));
  const smsCapacity = Math.floor(i.smsRatePerSec * i.windowSeconds);
  const waCapacity = Math.floor(i.waRatePerSec * i.windowSeconds);
  const smsShare = Math.floor(i.smsRatePerSec * i.windowSeconds * safety);
  const waShare = Math.floor(i.waRatePerSec * i.windowSeconds * safety);
  const smsPlanned = Math.min(targets, smsShare);
  const waPlanned = targets - smsPlanned;
  const feasible = waPlanned <= waShare;
  const smsSeconds = Math.ceil(smsPlanned / i.smsRatePerSec);
  const waSeconds = Math.ceil(waPlanned / i.waRatePerSec);
  const minimumWindowSeconds = Math.ceil(targets / ((i.smsRatePerSec + i.waRatePerSec) * safety));
  const allSmsSeconds = Math.ceil(targets / i.smsRatePerSec);
  const smsPaise = smsPlanned * i.smsPricePaise;
  const waPaise = waPlanned * i.waPricePaise;
  const allWaPaise = targets * i.waPricePaise;
  const notes: string[] = [];
  notes.push(`SMS alone could carry ${smsCapacity} of ${targets} targets in ${i.windowSeconds}s (${targets ? Math.round((100 * smsCapacity) / targets) : 100}%); all-SMS would take ${allSmsSeconds}s`);
  notes.push(`split by capacity: ${smsPlanned} on SMS (cap ${i.smsRatePerSec}/s x ${i.windowSeconds}s x ${safety}), ${waPlanned} on WhatsApp`);
  if (!feasible) notes.push(`INFEASIBLE: WhatsApp share ${waShare} < ${waPlanned}; needs a window of at least ${minimumWindowSeconds}s`);
  return {
    targets,
    windowSeconds: i.windowSeconds,
    smsRatePerSec: i.smsRatePerSec,
    waRatePerSec: i.waRatePerSec,
    safety,
    smsCapacity,
    waCapacity,
    smsShare,
    waShare,
    smsPlanned,
    waPlanned,
    smsHeadroom: Math.max(0, smsCapacity - smsPlanned),
    waHeadroom: Math.max(0, waCapacity - waPlanned),
    smsSeconds,
    waSeconds,
    finishSeconds: Math.max(smsSeconds, waSeconds),
    feasible,
    minimumWindowSeconds,
    allSmsSeconds,
    overflow: Math.max(0, waPlanned - waShare),
    cost: {
      smsPaise,
      waPaise,
      totalPaise: smsPaise + waPaise,
      allSmsPaise: targets * i.smsPricePaise,
      allWaPaise,
      savingVsAllWaPaise: allWaPaise - (smsPaise + waPaise),
    },
    notes,
  };
}

/** The stable order the split is made in. md5 hex compares identically in JavaScript and in PostgreSQL (digits < letters). */
export const stableSortKey = (candidateId: string): string => createHash('md5').update(candidateId).digest('hex');

export function stableOrder(candidateIds: readonly string[]): string[] {
  return candidateIds
    .map((id) => ({ id, key: stableSortKey(id) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((x) => x.id);
}

/**
 * Primary channel per candidate: the first `smsPlanned` in stable order go to SMS, the rest to WhatsApp.
 * Production derives the same split in SQL from a single cutoff key (see campaigns.ts) so chunked / resumed / parallel
 * planning agrees with this function by construction (asserted in the integration test).
 */
export function assignChannels(candidateIds: readonly string[], plan: Pick<CapacityPlan, 'smsPlanned'>): Map<string, PlanChannel> {
  const out = new Map<string, PlanChannel>();
  stableOrder(candidateIds).forEach((id, idx) => out.set(id, idx < plan.smsPlanned ? 'SMS' : 'WHATSAPP'));
  return out;
}

/** The sort key of the first WhatsApp target (exclusive upper bound of the SMS share), or null when everybody is on SMS. */
export function smsCutoffKey(candidateIds: readonly string[], smsPlanned: number): string | null {
  const keys = candidateIds.map(stableSortKey).sort();
  return smsPlanned >= keys.length ? null : keys[smsPlanned]!;
}

export const formatRupees = (paise: number): string => `Rs ${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

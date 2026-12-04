import { describe, it } from 'vitest';
import fc from 'fast-check';
import { decide, eligible, nextVersion } from '../../services/admitcards/domain';
import type { CandidateState, Decision, SeatState } from '../../services/admitcards/domain';

/**
 * The pure card lifecycle against an in-memory model: whatever order facts arrive in (seat versions, photo versions,
 * withdrawals, releases, cancellations - old and duplicate ones included), applying decide() after every change keeps
 * the card list lawful. This is the specification the SQL implementation (reissue.ts) is tested against in
 * admitcards-sequences.test.ts.
 */

type Fact =
  | { t: 'seat'; v: number; centre: number; seatNo: number; ground: boolean }
  | { t: 'photo'; v: number }
  | { t: 'withdraw' }
  | { t: 'release' }
  | { t: 'centre'; cancelled: boolean }
  | { t: 'complete' }
  | { t: 'plan' }
  | { t: 'render' };

interface Card {
  version: number;
  status: 'QUEUED' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN';
  centre: number;
  seatNo: number;
  ground: boolean;
  photoVersion: number;
}

class World {
  cand: CandidateState = { status: 'ACTIVE', completed: false, photoKey: null, photoVersion: 0 };
  seat: (SeatState & { v: number; centreNo: number }) | null = null;
  centreCancelled = new Map<number, boolean>();
  cards: Card[] = [];

  private seatState(): SeatState | null {
    if (!this.seat) return null;
    return { ...this.seat, centreCancelled: this.centreCancelled.get(this.seat.centreNo) === true };
  }
  private live(): Card | undefined {
    return this.cards.find((c) => c.status === 'QUEUED' || c.status === 'ISSUED');
  }

  settle(planning: boolean, force?: 'REISSUED'): void {
    const live = this.live();
    const seat = this.seatState();
    const d: Decision = decide(
      this.cand,
      seat,
      live ? { version: live.version, status: live.status as 'QUEUED' | 'ISSUED', seat: { centreId: `C-${live.centre}`, shift: 1, seatNo: live.seatNo, ground: live.ground, scribe: false }, photoVersion: live.photoVersion } : null,
      { hasHistory: this.cards.length > 0, planning, force },
    );
    const create = () => {
      this.cards.push({ version: nextVersion(Math.max(0, ...this.cards.map((c) => c.version))), status: 'QUEUED', centre: this.seat!.centreNo, seatNo: this.seat!.seatNo, ground: this.seat!.ground, photoVersion: this.cand.photoVersion });
    };
    switch (d.kind) {
      case 'KEEP':
        return;
      case 'CREATE':
        return create();
      case 'INVALIDATE':
        live!.status = d.status;
        return;
      case 'REPLACE':
        live!.status = 'SUPERSEDED';
        return create();
    }
  }

  apply(f: Fact): void {
    switch (f.t) {
      case 'complete':
        this.cand = { ...this.cand, completed: true, photoKey: this.cand.photoKey ?? 'k', photoVersion: Math.max(1, this.cand.photoVersion) };
        return this.settle(false);
      case 'seat':
        if (!this.seat || f.v > this.seat.v) {
          this.seat = { centreId: `C-${f.centre}`, centreNo: f.centre, shift: 1, seatNo: f.seatNo, ground: f.ground, scribe: false, released: false, centreCancelled: false, v: f.v };
        }
        return this.settle(false);
      case 'photo':
        if (f.v > this.cand.photoVersion) this.cand = { ...this.cand, photoKey: 'k', photoVersion: f.v };
        return this.settle(false);
      case 'withdraw':
        this.cand = { ...this.cand, status: 'WITHDRAWN' };
        return this.settle(false);
      case 'release':
        if (this.seat) this.seat = { ...this.seat, released: true };
        return this.settle(false);
      case 'centre':
        if (this.seat) this.centreCancelled.set(this.seat.centreNo, this.centreCancelled.get(this.seat.centreNo) === true || f.cancelled);
        return this.settle(false);
      case 'plan':
        return this.settle(true);
      case 'render': {
        const c = this.live();
        if (c?.status === 'QUEUED') c.status = 'ISSUED';
      }
    }
  }
}

const fact: fc.Arbitrary<Fact> = fc.oneof(
  fc.record({ t: fc.constant('seat' as const), v: fc.integer({ min: 1, max: 5 }), centre: fc.integer({ min: 1, max: 3 }), seatNo: fc.integer({ min: 1, max: 4 }), ground: fc.boolean() }),
  fc.record({ t: fc.constant('photo' as const), v: fc.integer({ min: 1, max: 4 }) }),
  fc.constant<Fact>({ t: 'withdraw' }),
  fc.constant<Fact>({ t: 'release' }),
  fc.record({ t: fc.constant('centre' as const), cancelled: fc.boolean() }),
  fc.constant<Fact>({ t: 'complete' }),
  fc.constant<Fact>({ t: 'plan' }),
  fc.constant<Fact>({ t: 'render' }),
);

describe('card lifecycle (pure model)', () => {
  it('after every fact: at most one live card; it matches the candidate; versions only grow; invalid cards stay invalid', () => {
    fc.assert(
      fc.property(fc.array(fact, { maxLength: 60 }), (facts) => {
        const w = new World();
        let invalidEver = new Set<number>();
        for (const f of facts) {
          w.apply(f);
          const live = w.cards.filter((c) => c.status === 'QUEUED' || c.status === 'ISSUED');
          if (live.length > 1) throw new Error(`two live cards after ${JSON.stringify(f)}`);
          const versions = w.cards.map((c) => c.version);
          if (versions.some((v, i) => i > 0 && v <= versions[i - 1]!)) throw new Error('versions not strictly increasing');
          if (live[0]) {
            const l = live[0];
            const ok = eligible(w.cand, w['seatState']());
            if (!ok) throw new Error(`a live card exists for an ineligible candidate after ${JSON.stringify(f)}`);
            if (l.photoVersion !== w.cand.photoVersion) throw new Error(`stale photo on the live card after ${JSON.stringify(f)}`);
            const s = w.seat!;
            if (l.seatNo !== s.seatNo || l.centre !== s.centreNo || l.ground !== s.ground) throw new Error(`stale seat on the live card after ${JSON.stringify(f)}`);
          }
          for (const c of w.cards) {
            if (c.status === 'SUPERSEDED' || c.status === 'WITHDRAWN') invalidEver.add(c.version);
            else if (invalidEver.has(c.version)) throw new Error('an invalidated card came back to life');
          }
        }
        invalidEver = new Set();
      }),
      { numRuns: 2000 },
    );
  });

  it('a release (planner) always converges: afterwards every entitled candidate has exactly one live card, nobody else has', () => {
    fc.assert(
      fc.property(fc.array(fact, { maxLength: 60 }), (facts) => {
        const w = new World();
        for (const f of facts) w.apply(f);
        w.apply({ t: 'plan' });
        const live = w.cards.filter((c) => c.status === 'QUEUED' || c.status === 'ISSUED');
        const entitled = eligible(w.cand, w['seatState']());
        if (live.length !== (entitled ? 1 : 0)) throw new Error(`entitled=${entitled} but ${live.length} live cards`);
        if (live[0] && (live[0].photoVersion !== w.cand.photoVersion || live[0].seatNo !== w.seat!.seatNo)) throw new Error('live card does not match the facts after a release');
      }),
      { numRuns: 2000 },
    );
  });

  it('an operator force-reissue never leaves two live cards and always yields a card matching the facts', () => {
    fc.assert(
      fc.property(fc.array(fact, { maxLength: 40 }), (facts) => {
        const w = new World();
        for (const f of facts) w.apply(f);
        w.apply({ t: 'plan' });
        w.settle(false, 'REISSUED');
        const live = w.cards.filter((c) => c.status === 'QUEUED' || c.status === 'ISSUED');
        if (live.length > 1) throw new Error('two live cards after force');
        if (live[0] && live[0].photoVersion !== w.cand.photoVersion) throw new Error('forced card has the wrong photo');
      }),
      { numRuns: 1000 },
    );
  });
});

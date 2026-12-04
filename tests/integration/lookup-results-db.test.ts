import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '@ph/contracts';
import { PermanentError, withTx } from '@ph/kernel';
import { applyForQueue } from '../../services/lookup/projections';
import { lookupInvariants } from '../../services/lookup/invariants';
import { T0, published, rowsEvent, staged, withdrawn } from '../unit/lookup-fixtures';
import { startHarness } from './lookup-harness';
import type { Harness } from './lookup-harness';

const Q = QUEUES.lookupResults;
let h: Harness;
beforeAll(async () => void (h = await startHarness()), 60_000);
afterAll(async () => void (await h.close()));

const rev = async (x: string, r: number) => (await h.db.pool.query(`select * from result_revisions where exam_id = $1 and revision = $2`, [x, r])).rows[0];
const readyEvents = async (x: string) =>
  (await h.db.pool.query(`select body->'payload' as payload from outbox where body->>'type' = 'lookup.revision_ready' and body->>'examId' = $1`, [x])).rows.map((r) => r.payload);
const ns = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('lookup results projection: READY exactly once', () => {
  it('header + all pages => READY and lookup.revision_ready is emitted once, with revision, count and digest', async () => {
    const x = h.exam();
    await h.deliver(Q, staged(x, 1, 4, T0 + 3_600_000));
    expect((await rev(x, 1)).status).toBe('STAGING');
    await h.deliver(Q, rowsEvent(x, 1, ns(1, 2), 0));
    expect((await rev(x, 1)).status).toBe('STAGING');
    expect(await readyEvents(x)).toHaveLength(0);
    await h.deliver(Q, rowsEvent(x, 1, ns(3, 4), 1));
    expect(await rev(x, 1)).toMatchObject({ status: 'READY', received: 4, count: 4 });
    expect(await readyEvents(x)).toEqual([{ revision: 1, count: 4, digest: 'digest-1' }]);
    await h.deliver(Q, rowsEvent(x, 1, ns(1, 4), 0)); // everything again, new message id
    await h.deliver(Q, staged(x, 1, 4, T0 + 3_600_000)); // header again
    expect(await readyEvents(x)).toHaveLength(1);
  });

  it('pages BEFORE the header: a placeholder holds them, nothing is READY until the header arrives, then it is READY once', async () => {
    const x = h.exam();
    await h.deliver(Q, rowsEvent(x, 1, ns(1, 3)));
    expect(await rev(x, 1)).toMatchObject({ status: 'STAGING', received: 3, count: null, publish_at: null });
    await h.deliver(Q, staged(x, 1, 3, T0 + 1000));
    expect(await rev(x, 1)).toMatchObject({ status: 'READY', received: 3 });
    expect(await readyEvents(x)).toHaveLength(1);
  });

  it('duplicate rows inside one page and across pages are counted once', async () => {
    const x = h.exam();
    await h.deliver(Q, staged(x, 1, 3, T0));
    await h.deliver(Q, rowsEvent(x, 1, [1, 1, 2, 2, 1]));
    expect((await rev(x, 1)).received).toBe(2);
    await h.deliver(Q, rowsEvent(x, 1, [2, 3, 3]));
    expect(await rev(x, 1)).toMatchObject({ received: 3, status: 'READY' });
  });

  it('the last pages delivered IN PARALLEL (and duplicated) by several consumers still emit exactly once', async () => {
    const x = h.exam();
    await h.deliver(Q, staged(x, 1, 120, T0 + 1000));
    const pages = Array.from({ length: 12 }, (_, i) => rowsEvent(x, 1, ns(i * 10 + 1, i * 10 + 10), i));
    await Promise.all([...pages, ...pages.slice(4), ...pages.slice(0, 3)].map((e) => h.deliver(Q, e)));
    expect(await rev(x, 1)).toMatchObject({ status: 'READY', received: 120, count: 120 });
    expect(await readyEvents(x)).toHaveLength(1);
    expect((await lookupInvariants(h.svc, x)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('a replay (live: false) rebuilds the READY state without announcing it again', async () => {
    const x = h.exam();
    await withTx(h.db.pool, async (tx) => {
      await applyForQueue(Q.name, tx, h.deps, staged(x, 1, 2, T0), { live: false });
      await applyForQueue(Q.name, tx, h.deps, rowsEvent(x, 1, [1, 2]), { live: false });
    });
    expect((await rev(x, 1)).status).toBe('READY');
    expect(await readyEvents(x)).toHaveLength(0);
  });

  it('too few rows never makes a revision READY', async () => {
    const x = h.exam();
    await h.deliver(Q, staged(x, 1, 5, T0));
    await h.deliver(Q, rowsEvent(x, 1, ns(1, 4)));
    expect((await rev(x, 1)).status).toBe('STAGING');
  });

  it('more distinct rows than announced, after READY, is a permanent error and leaves the revision intact', async () => {
    const x = h.exam();
    await h.deliver(Q, staged(x, 1, 2, T0));
    await h.deliver(Q, rowsEvent(x, 1, [1, 2]));
    await expect(h.deliver(Q, rowsEvent(x, 1, [3]))).rejects.toBeInstanceOf(PermanentError);
    expect(await rev(x, 1)).toMatchObject({ status: 'READY', received: 2, count: 2 });
  });
});

describe('lookup results projection: withdrawal and informational publication', () => {
  it('withdrawn before anything else: header and rows arriving later never revive it', async () => {
    const x = h.exam();
    await h.deliver(Q, withdrawn(x, 2, 'wrong spec'));
    await h.deliver(Q, staged(x, 2, 2, T0));
    await h.deliver(Q, rowsEvent(x, 2, [1, 2]));
    expect(await rev(x, 2)).toMatchObject({ status: 'WITHDRAWN', received: 2, count: 2, withdrawn_reason: 'wrong spec' });
    expect(await readyEvents(x)).toHaveLength(0);
  });

  it('withdrawn after READY: it never becomes visible again', async () => {
    const x = h.exam();
    await h.deliver(Q, staged(x, 1, 1, T0));
    await h.deliver(Q, rowsEvent(x, 1, [1]));
    await h.deliver(Q, withdrawn(x, 1));
    expect((await rev(x, 1)).status).toBe('WITHDRAWN');
    await h.deliver(Q, rowsEvent(x, 1, [1]));
    await h.deliver(Q, staged(x, 1, 1, T0));
    expect((await rev(x, 1)).status).toBe('WITHDRAWN');
  });

  it('result.published only records published_at: it never makes anything READY or visible, and it can arrive first', async () => {
    const x = h.exam();
    await h.deliver(Q, published(x, 1, T0, T0 + 5_000));
    expect(await rev(x, 1)).toMatchObject({ status: 'STAGING', count: null });
    expect((await rev(x, 1)).published_at.toISOString()).toBe(new Date(T0 + 5_000).toISOString());
    await h.deliver(Q, staged(x, 1, 1, T0));
    await h.deliver(Q, rowsEvent(x, 1, [1]));
    expect((await rev(x, 1)).status).toBe('READY');
  });

  it('a second header that disagrees with the sealed one is rejected, not merged', async () => {
    const x = h.exam();
    await h.deliver(Q, staged(x, 1, 3, T0));
    await expect(h.deliver(Q, staged(x, 1, 99, T0 + 60_000))).rejects.toBeInstanceOf(PermanentError);
    expect(await rev(x, 1)).toMatchObject({ count: 3 });
  });
});

describe('lookup result revisions: the database refuses to break the invariants', () => {
  const setup = async (count = 2, rows = 2) => {
    const x = h.exam();
    await h.deliver(Q, staged(x, 1, count, T0 + 60_000));
    await h.deliver(Q, rowsEvent(x, 1, ns(1, rows)));
    return x;
  };

  it('a revision with missing rows cannot be marked READY, whoever tries', async () => {
    const x = await setup(5, 3);
    await expect(h.db.pool.query(`update result_revisions set status = 'READY' where exam_id = $1`, [x])).rejects.toThrow(/result_revisions_ready_is_complete_ck/);
  });

  it('a READY revision cannot lose a row or gain a surplus one', async () => {
    const x = await setup(2, 2);
    expect((await rev(x, 1)).status).toBe('READY');
    await expect(h.db.pool.query(`delete from result_rows where exam_id = $1 and roll_no = 'SG26000001'`, [x])).rejects.toThrow(/ready_is_complete/);
    await expect(h.db.pool.query(`insert into result_rows values ($1, 1, 'SG26999999', 'zzz', '{}')`, [x])).rejects.toThrow(/ready_is_complete/);
  });

  it('received follows the rows the database holds, even for writers that bypass the application', async () => {
    const x = await setup(10, 2);
    await h.db.pool.query(`insert into result_rows values ($1, 1, 'SG26777777', 'direct', '{}')`, [x]);
    expect((await rev(x, 1)).received).toBe(3);
    await h.db.pool.query(`delete from result_rows where exam_id = $1 and roll_no = 'SG26777777'`, [x]);
    expect((await rev(x, 1)).received).toBe(2);
  });

  it('a WITHDRAWN revision can never be restored, and READY can never go back to STAGING', async () => {
    const x = await setup(1, 1);
    await expect(h.db.pool.query(`update result_revisions set status = 'STAGING' where exam_id = $1`, [x])).rejects.toThrow(/cannot go back to STAGING/);
    await h.db.pool.query(`update result_revisions set status = 'WITHDRAWN' where exam_id = $1`, [x]);
    await expect(h.db.pool.query(`update result_revisions set status = 'READY' where exam_id = $1`, [x])).rejects.toThrow(/withdrawn and can never be restored/);
    await expect(h.db.pool.query(`update result_revisions set status = 'STAGING' where exam_id = $1`, [x])).rejects.toThrow(/withdrawn and can never be restored/);
  });

  it('the announced minute, size and digest of a sealed revision cannot be changed', async () => {
    const x = await setup(2, 1);
    await expect(h.db.pool.query(`update result_revisions set publish_at = publish_at - interval '1 hour' where exam_id = $1`, [x])).rejects.toThrow(/sealed/);
    await expect(h.db.pool.query(`update result_revisions set count = 1 where exam_id = $1`, [x])).rejects.toThrow(/sealed/);
    await expect(h.db.pool.query(`update result_revisions set digest = 'other' where exam_id = $1`, [x])).rejects.toThrow(/sealed/);
  });

  it('rows cannot exist without their revision (foreign key)', async () => {
    await expect(h.db.pool.query(`insert into result_rows values ('no-such-exam', 1, 'R', 'c', '{}')`)).rejects.toThrow(/result_rows_revision_fk/);
  });

  it('deleting a revision (what a rebuild does) takes its rows with it, even when it is READY', async () => {
    const x = await setup(2, 2);
    await h.db.pool.query(`delete from result_revisions where exam_id = $1`, [x]);
    expect((await h.db.pool.query(`select count(*)::int as n from result_rows where exam_id = $1`, [x])).rows[0].n).toBe(0);
  });
});

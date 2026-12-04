import { uuidv5 } from '@ph/kernel';
import type { Envelope, PayloadOf } from '@ph/contracts';
import type { Queryable } from '@ph/kernel';
import type { NotifyDeps } from './delivery';
import { laneQueue, sendJobId } from './delivery';
import { enqueueMany } from './outbox-bulk';
import { renderAlert, renderCardReady, renderCardReissued, renderRefund } from './templates';

export interface ExamSettings {
  examId: string;
  notifyCardReady: boolean;
  smsReceiptTimeoutSec: number | null;
  waReceiptTimeoutSec: number | null;
  onCallPhone: string | null;
}

export async function getExamSettings(db: Queryable, examId: string): Promise<ExamSettings> {
  const r = (await db.query(`select notify_card_ready, sms_receipt_timeout_sec, wa_receipt_timeout_sec, on_call_phone from exam_settings where exam_id = $1`, [examId])).rows[0];
  return {
    examId,
    notifyCardReady: r?.notify_card_ready ?? false,
    smsReceiptTimeoutSec: r?.sms_receipt_timeout_sec ?? null,
    waReceiptTimeoutSec: r?.wa_receipt_timeout_sec ?? null,
    onCallPhone: r?.on_call_phone ?? null,
  };
}

export async function updateExamSettings(db: Queryable, examId: string, patch: Partial<Omit<ExamSettings, 'examId'>>, atIso: string): Promise<ExamSettings> {
  await db.query(`insert into exam_settings (exam_id, updated_at) values ($1, $2::timestamptz) on conflict (exam_id) do nothing`, [examId, atIso]);
  await db.query(
    `update exam_settings set
        notify_card_ready = coalesce($2::boolean, notify_card_ready),
        sms_receipt_timeout_sec = case when $3::boolean then $4::int else sms_receipt_timeout_sec end,
        wa_receipt_timeout_sec = case when $5::boolean then $6::int else wa_receipt_timeout_sec end,
        on_call_phone = case when $7::boolean then $8::text else on_call_phone end,
        updated_at = $9::timestamptz
      where exam_id = $1`,
    [
      examId,
      patch.notifyCardReady ?? null,
      patch.smsReceiptTimeoutSec !== undefined,
      patch.smsReceiptTimeoutSec ?? null,
      patch.waReceiptTimeoutSec !== undefined,
      patch.waReceiptTimeoutSec ?? null,
      patch.onCallPhone !== undefined,
      patch.onCallPhone ?? null,
      atIso,
    ],
  );
  return getExamSettings(db, examId);
}

const examShortName = async (db: Queryable, examId: string): Promise<string> => (await db.query<{ short_name: string }>(`select short_name from exams where exam_id = $1`, [examId])).rows[0]?.short_name ?? examId.toUpperCase();

/** exam.created may arrive after other events of the exam: upsert, never assume. */
export async function onExamCreated(db: Queryable, examId: string, p: PayloadOf<'exam.created'>): Promise<void> {
  await db.query(
    `insert into exams (exam_id, name, short_name) values ($1, $2, $3) on conflict (exam_id) do update set name = excluded.name, short_name = excluded.short_name`,
    [examId, p.name, p.shortName],
  );
}

/** application.completed -> contacts. The record's submittedAt is its version: an older event never overwrites a newer one. */
export async function onApplicationCompleted(db: Queryable, examId: string, p: PayloadOf<'application.completed'>): Promise<number> {
  const byId = new Map<string, (typeof p.items)[number]>();
  for (const i of p.items) {
    const prev = byId.get(i.candidateId);
    if (!prev || prev.submittedAt <= i.submittedAt) byId.set(i.candidateId, i); // one row per candidate per statement
  }
  const items = [...byId.values()];
  if (items.length === 0) return 0;
  const r = await db.query(
    `insert into contacts (exam_id, candidate_id, roll_no, name, phone, email, submitted_at)
     select $1, u.cid, u.roll, u.name, u.phone, u.email, u.sub::timestamptz
       from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) as u(cid, roll, name, phone, email, sub)
     on conflict (exam_id, candidate_id) do update
        set roll_no = excluded.roll_no, name = excluded.name, phone = excluded.phone, email = excluded.email, submitted_at = excluded.submitted_at, updated_at = now()
      where excluded.submitted_at >= contacts.submitted_at`,
    [examId, items.map((i) => i.candidateId), items.map((i) => i.rollNo), items.map((i) => i.name), items.map((i) => i.phone), items.map((i) => i.email), items.map((i) => i.submittedAt)],
  );
  return r.rowCount ?? 0;
}

type CardItem = PayloadOf<'card.issued'>['items'][number];

/**
 * card.issued -> CARD_REISSUED (version >= 2) / CARD_READY (version 1, only when the exam setting notifyCardReady is on).
 * Exactly one notification per (candidate, card version), however often the event is delivered:
 *  - card_versions is a monotonic high-water mark: only a STRICTLY newer version advances it and creates a notification,
 *    so a late v2 after v3 is silent (and a pending v2 is suppressed when v3 arrives - see runSendJob)
 *  - notifications.dedupe_key = card:<candidateId>:v<version> is UNIQUE
 * Sent on SMS at queue priority 9 (urgent: it overtakes the result backlog), WhatsApp is the fallback via the ladder.
 */
export async function onCardIssued(deps: NotifyDeps, db: Queryable, examId: string, atIso: string, p: PayloadOf<'card.issued'>): Promise<{ advanced: number; notified: number }> {
  const best = new Map<string, CardItem>();
  for (const i of p.items) {
    const prev = best.get(i.candidateId);
    if (!prev || prev.version < i.version) best.set(i.candidateId, i);
  }
  const items = [...best.values()];
  if (items.length === 0) return { advanced: 0, notified: 0 };

  const adv = await db.query<{ candidate_id: string; latest_version: number }>(
    `insert into card_versions (exam_id, candidate_id, latest_version, updated_at)
     select $1, u.cid, u.v, $4::timestamptz from unnest($2::text[], $3::int[]) as u(cid, v)
     on conflict (exam_id, candidate_id) do update set latest_version = excluded.latest_version, updated_at = excluded.updated_at
        where excluded.latest_version > card_versions.latest_version
     returning candidate_id, latest_version`,
    [examId, items.map((i) => i.candidateId), items.map((i) => i.version), atIso],
  );
  const advanced = new Set(adv.rows.map((r) => r.candidate_id));
  const settings = await getExamSettings(db, examId);
  const examShort = await examShortName(db, examId);
  const ctx = { examShort, publicBaseUrl: deps.cfg.publicBaseUrl };
  const todo = items.filter((i) => advanced.has(i.candidateId) && (i.version >= 2 || settings.notifyCardReady));
  if (todo.length === 0) return { advanced: advanced.size, notified: 0 };

  const rows = todo.map((i) => {
    const reissued = i.version >= 2;
    const dedupe = `card:${i.candidateId}:v${i.version}`;
    const text = reissued
      ? renderCardReissued(ctx, { rollNo: i.rollNo, version: i.version, centreName: i.centre.name, district: i.centre.district, shiftLabel: i.shift.label, date: i.shift.date, startTime: i.shift.startTime, seatNo: i.seatNo })
      : renderCardReady(ctx, { rollNo: i.rollNo });
    return {
      id: uuidv5(`notif:${dedupe}`),
      cid: i.candidateId,
      kind: reissued ? 'CARD_REISSUED' : 'CARD_READY',
      dedupe,
      payload: JSON.stringify({ text, version: i.version, rollNo: i.rollNo, centreId: i.centre.id, centreName: i.centre.name, shiftId: i.shift.id, seatNo: i.seatNo }),
    };
  });
  const ins = await db.query<{ id: string }>(
    `insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, planned_channel, priority, payload, created_at)
     select u.id, $1, u.cid, u.kind, u.dedupe, 'SMS', 9, u.payload::jsonb, $2::timestamptz
       from unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[]) as u(id, cid, kind, dedupe, payload)
     on conflict (dedupe_key) do nothing returning id`,
    [examId, atIso, rows.map((r) => r.id), rows.map((r) => r.cid), rows.map((r) => r.kind), rows.map((r) => r.dedupe), rows.map((r) => r.payload)],
  );
  await enqueueMany(db, laneQueue(deps.queues, 'SMS'), examId, ins.rows.map((r) => ({ id: sendJobId(r.id, 'SMS'), payload: { notificationId: r.id, channel: 'SMS', attempt: 0 }, priority: 9 })));
  return { advanced: advanced.size, notified: ins.rows.length };
}

/** payment.refunded -> REFUND_ISSUED on SMS. One per refund reference. */
export async function onRefund(deps: NotifyDeps, db: Queryable, examId: string, atIso: string, p: PayloadOf<'payment.refunded'>): Promise<boolean> {
  const dedupe = `refund:${p.refundRef}`;
  const roll = (await db.query<{ roll_no: string }>(`select roll_no from contacts where exam_id = $1 and candidate_id = $2`, [examId, p.candidateId])).rows[0]?.roll_no;
  const text = renderRefund({ examShort: await examShortName(db, examId), publicBaseUrl: deps.cfg.publicBaseUrl }, { rollNo: roll, amountPaise: p.amountPaise, reason: p.reason });
  const id = uuidv5(`notif:${dedupe}`);
  const ins = await db.query<{ id: string }>(
    `insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, planned_channel, priority, payload, created_at)
     values ($1, $2, $3, 'REFUND_ISSUED', $4, 'SMS', 5, $5::jsonb, $6::timestamptz) on conflict (dedupe_key) do nothing returning id`,
    [id, examId, p.candidateId, dedupe, JSON.stringify({ text, refundRef: p.refundRef, amountPaise: p.amountPaise, reason: p.reason, refId: p.refId }), atIso],
  );
  if (!ins.rowCount) return false;
  await enqueueMany(db, laneQueue(deps.queues, 'SMS'), examId, [{ id: sendJobId(id, 'SMS'), payload: { notificationId: id, channel: 'SMS', attempt: 0 }, priority: 5 }]);
  return true;
}

/**
 * ops.alert -> alerts table ("someone is told": visible in the control room, ackable). CRITICAL alerts also fan out ONE SMS
 * to the on-call contact through the very same reserve/send protocol (dedupe key alert:<id>). A budget (alertSmsBudget per
 * 10 exam-clock minutes) stops an alert storm from eating the SMS cap that candidates need; over-budget alerts stay visible.
 */
export async function onAlert(deps: NotifyDeps, db: Queryable, env: Envelope<PayloadOf<'ops.alert'>>): Promise<{ stored: boolean; sms: 'sent' | 'suppressed' | 'none' }> {
  const p = env.payload;
  const ins = await db.query(
    `insert into alerts (id, exam_id, kind, severity, service, subject, message, ref, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz) on conflict (id) do nothing`,
    [env.id, env.examId, p.kind, p.severity, p.service, p.subject, p.message, JSON.stringify(p.ref ?? {}), env.occurredAt],
  );
  if (!ins.rowCount) return { stored: false, sms: 'none' };
  if (p.severity !== 'critical') return { stored: true, sms: 'none' };

  const recent = (
    await db.query<{ n: number }>(`select count(*)::int as n from notifications where exam_id = $1 and kind = 'OPS_ALERT' and created_at > $2::timestamptz - interval '10 minutes'`, [env.examId, env.occurredAt])
  ).rows[0]!.n;
  if (recent >= deps.cfg.alertSmsBudget) {
    await db.query(`update alerts set ref = ref || '{"smsSuppressed": true}'::jsonb where id = $1`, [env.id]);
    return { stored: true, sms: 'suppressed' };
  }
  const settings = await getExamSettings(db, env.examId);
  const to = settings.onCallPhone ?? deps.cfg.onCallPhone;
  const nid = uuidv5(`notif:alert:${env.id}`);
  const text = renderAlert(p);
  const n = await db.query(
    `insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, planned_channel, priority, payload, created_at)
     values ($1, $2, null, 'OPS_ALERT', $3, 'SMS', 9, $4::jsonb, $5::timestamptz) on conflict (dedupe_key) do nothing`,
    [nid, env.examId, `alert:${env.id}`, JSON.stringify({ text, to, alertId: env.id }), env.occurredAt],
  );
  await db.query(`update alerts set sms_notification_id = $2 where id = $1`, [env.id, nid]);
  if (n.rowCount) await enqueueMany(db, laneQueue(deps.queues, 'SMS'), env.examId, [{ id: sendJobId(nid, 'SMS'), payload: { notificationId: nid, channel: 'SMS', attempt: 0 }, priority: 9 }]);
  return { stored: true, sms: 'sent' };
}

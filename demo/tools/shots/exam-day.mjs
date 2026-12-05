/* Shots of exam day and after. Each expects the platform in the state the previous phase of prepare.mjs left it in. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, EXAM, asRole, caller, tokenFor } from '../lib.mjs';
import { openStudio, record } from '../recorder.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const settle = async (page, ms = 700) => {
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(ms);
};

export const shots = {
  /** B5: at the gate a volunteer scans the admit card with a tablet; the desk reads the QR code, checks it against the lookup service and marks the candidate present */
  async 'checkin-desk'() {
    // the clip the fake camera plays is the candidate's real admit card, so it is made from the card as it is now
    const made = spawnSync('node', [path.resolve(here, '..', 'camera.mjs')], { stdio: 'inherit' });
    if (made.status !== 0) throw new Error('camera feed could not be made');
    const feed = path.resolve(here, '..', '..', 'work', 'camera', 'feed.mjpeg');
    const studio = await openStudio({ viewport: { width: 820, height: 1180 }, dsf: 2, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${feed}`] });
    studio.base = BASE;
    try {
      const ctx = await asRole(studio, 'centre', { permissions: ['camera'] });
      await record(
        studio,
        'checkin-desk',
        async (shot, page) => {
          const figs = page.locator('.ck-prog');
          await figs.waitFor({ timeout: 20000 });
          await shot.hold(1200);
          await shot.mark('progress-before', figs, { pad: 10 });
          await shot.hold(900);
          await shot.click(page.getByRole('button', { name: 'Scan with camera' }), { ms: 600 });
          await page.locator('.vscanner-preview[data-ready="true"]').waitFor({ timeout: 15000 });
          await shot.mark('camera', page.locator('.vscanner-preview'), { pad: 0 });
          await page.getByText(/Marked present at/).waitFor({ timeout: 20000 });
          await shot.hold(500);
          await shot.mark('verdict', page.locator('.ck-result').first(), { pad: 4 });
          await shot.hold(2600);
          await shot.scroll(-640, { ms: 1000 });
          await page.waitForFunction(() => /\b13\b/.test(document.querySelector('.ck-figs')?.textContent ?? ''), null, { timeout: 25000 });
          await shot.hold(300);
          await shot.mark('progress-after', figs, { pad: 10 });
          await shot.hold(2200);
        },
        { ctx, url: `${studio.base}/console/checkin`, ready: settle, touch: true },
      );
    } finally {
      await studio.close();
    }
  },
  /** B6: every sheet came in from a district hub and was read; nothing waits for a machine or a person */
  async 'scanning-desk'(studio) {
    const ctx = await asRole(studio, 'scanning_ops');
    await record(
      studio,
      'scanning-desk',
      async (shot, page) => {
        const panel = page.getByText('Where scanning stands', { exact: true });
        await panel.waitFor({ timeout: 20000 });
        await shot.hold(900);
        const received = page.getByText('Sheets received', { exact: true });
        await shot.point(received, { ms: 800, fx: 0.2 });
        await shot.mark('summary', page.locator('main').locator('section, div').filter({ has: panel }).last(), { pad: 6 });
        await shot.mark('received', received, { pad: 14 });
        await shot.hold(1800);
        await shot.click(page.getByRole('tab', { name: 'Hubs and uploads' }), { ms: 800 });
        await page.getByText('Scanning hubs').waitFor({ timeout: 15000 });
        await shot.hold(400);
        await shot.mark('hubs', page.getByText('Scanning hubs'), { pad: 20 });
        await shot.scroll(260, { ms: 1100 });
        await shot.hold(2200);
      },
      { ctx, url: `${studio.base}/console/scanning`, ready: settle },
    );
  },

  /** B7: marks are normalised across shifts and the result is staged: sealed until the announced minute, for everyone at once */
  async 'results-desk-sealed'(studio) {
    const ctx = await asRole(studio, 'results_officer');
    await record(
      studio,
      'results-desk-sealed',
      async (shot, page) => {
        const next = page.getByText('NEXT PUBLICATION', { exact: false }).first();
        await next.waitFor({ timeout: 20000 });
        await shot.hold(900);
        await shot.point(page.getByText(/to go/).first(), { ms: 900 });
        await shot.mark('seal', page.getByText('Goes live Wed 10 Feb 2027', { exact: false }).first(), { pad: 40 });
        await shot.hold(1700);
        await shot.scroll(330, { ms: 1200 });
        await shot.mark('gate', page.getByText('Publication gate', { exact: true }), { pad: 18 });
        await shot.hold(2600);
        await shot.scroll(-330, { ms: 800 });
        await shot.click(page.getByRole('tab', { name: 'Revisions' }), { ms: 800 });
        await page.getByText('Sealed, waiting for its time').waitFor({ timeout: 15000 });
        await shot.scroll(420, { ms: 1200 });
        await shot.mark('manifest', page.getByText('Sealed, waiting for its time'), { pad: 40 });
        await shot.hold(2600);
      },
      { ctx, url: `${studio.base}/console/results`, ready: settle },
    );
  },

  /** the candidate's dashboard on exam night: five of six steps done, the result is waiting for its minute */
  async 'cand-dash-sealed'(studio) {
    const ctx = await asRole(studio, 'candidate');
    await record(
      studio,
      'cand-dash-sealed',
      async (shot, page) => {
        const steps = page.getByText('Your steps', { exact: true });
        await steps.waitFor({ timeout: 20000 });
        await shot.hold(1000);
        await shot.point(page.getByText('Waiting for the result', { exact: true }), { ms: 800 });
        await shot.mark('next', page.getByText('Waiting for the result', { exact: true }), { pad: 60 });
        await shot.hold(1500);
        await shot.scroll(360, { ms: 1200 });
        await shot.mark('steps', steps, { pad: 20 });
        await shot.hold(2400);
      },
      { ctx, url: `${studio.base}/portal`, ready: settle },
    );
  },
  /** B8: the announced minute arrives. The page was sealed, it counts down, and the result appears by itself, for everyone at the same moment */
  async 'cand-result-live'(studio) {
    const ctx = await asRole(studio, 'candidate');
    await record(
      studio,
      'cand-result-live',
      async (shot, page) => {
        await shot.mark('countdown', page.locator('.desk-stat'), { pad: 24 });
        const head = page.locator('.sc-headline');
        await head.waitFor({ timeout: 90000 });
        await shot.hold(1400);
        await shot.mark('title', page.locator('.sc-titlebar'), { pad: 10 });
        await shot.mark('headline', head, { pad: 14 });
        await shot.hold(2000);
        await shot.scroll(470, { ms: 1400 });
        await shot.mark('verdict', page.locator('.sc-verdict').first(), { pad: 14 });
        await shot.hold(2400);
        await shot.scroll(520, { ms: 1500 });
        await shot.hold(2400);
      },
      { ctx, url: `${studio.base}/portal/result`, ready: (page) => page.getByRole('timer').waitFor({ timeout: 20000 }) },
    );
  },
  /** B9: the department's own portal: the selection list is there at the announced minute, and a signed notification reached its server */
  async 'dept-selection'(studio) {
    const ctx = await asRole(studio, 'department');
    await record(
      studio,
      'dept-selection',
      async (shot, page) => {
        const status = page.getByText('Published revision', { exact: true });
        await status.waitFor({ timeout: 20000 });
        await shot.hold(1000);
        await shot.mark('status', page.locator('dl').first(), { pad: 14 });
        await shot.point(status, { ms: 800, fx: 0.3 });
        await shot.hold(1400);
        const find = page.getByPlaceholder(/roll number or name/i).first();
        await find.scrollIntoViewIfNeeded();
        await shot.click(find, { ms: 800 });
        await shot.type('SG26000001', { base: 55 });
        const row = page.getByRole('row', { name: /SG26000001/ }).first();
        await row.waitFor({ timeout: 10000 });
        await shot.hold(400);
        await shot.mark('row', row, { pad: 6 });
        await shot.point(row, { ms: 700, fx: 0.4 });
        await shot.hold(2200);
        await shot.scroll(-600, { ms: 700 });
        await shot.click(page.getByRole('tab', { name: 'Deliveries' }), { ms: 800 });
        await page.getByText('Your server has acknowledged the notification.').waitFor({ timeout: 15000 });
        await shot.hold(400);
        await shot.mark('delivery', page.getByText('Your server has acknowledged the notification.'), { pad: 60 });
        await shot.hold(2600);
      },
      { ctx, url: `${studio.base}/dept`, ready: settle },
    );
  },

  /** B10: one candidate, one timeline: everything that happened to SG26000001, in order, from every service */
  async 'helpdesk-timeline'(studio) {
    const ctx = await asRole(studio, 'helpdesk');
    await record(
      studio,
      'helpdesk-timeline',
      async (shot, page) => {
        const box = page.getByLabel('Roll number');
        await box.waitFor({ timeout: 20000 });
        await shot.hold(700);
        await shot.click(box, { ms: 700 });
        await shot.type('SG26000001', { base: 60 });
        await shot.click(page.getByRole('button', { name: 'Look up' }), { ms: 600 });
        await page.getByText('Application submitted').first().waitFor({ timeout: 20000 });
        await shot.hold(700);
        await shot.mark('timeline', page.getByText('Application submitted').first(), { pad: 60 });
        await shot.hold(1500);
        await shot.scroll(300, { ms: 1400 });
        await shot.hold(1500);
        await shot.scroll(300, { ms: 1400 });
        await shot.hold(2200);
      },
      { ctx, url: `${studio.base}/console/helpdesk`, ready: settle },
    );
  },
  /** B10: the trace of one request, followed across the services it touched: the HTTP call, the event it published, and the queues that carried it */
  async 'control-trace'(studio) {
    const admin = caller(await tokenFor('admin'));
    const submitted = (await admin('GET', `/api/v1/history/events?examId=${EXAM}&types=application.submitted&limit=1`)).body.events[0];
    const ctx = await asRole(studio, 'controller');
    await record(
      studio,
      'control-trace',
      async (shot, page) => {
        await page.getByRole('tab', { name: 'Diagnostics' }).waitFor({ timeout: 20000 });
        await shot.hold(700);
        await shot.click(page.getByRole('tab', { name: 'Diagnostics' }), { ms: 800 });
        const id = page.getByLabel('Trace ID');
        await shot.click(id, { ms: 700 });
        await shot.type(submitted.traceId, { base: 45 });
        await shot.hold(300);
        await shot.click(page.getByRole('button', { name: 'Open trace' }), { ms: 600 });
        const summary = page.getByText(/steps across \d+ components/);
        await summary.waitFor({ timeout: 20000 });
        await shot.hold(600);
        await shot.mark('trace', summary, { pad: 160 });
        await shot.hold(1800);
        await shot.scroll(200, { ms: 1000 });
        await shot.hold(2600);
      },
      { ctx, url: `${studio.base}/console`, ready: settle },
    );
  },

  /** the ten rules of the brief, checked against the live platform: every one holds */
  async 'control-integrity'(studio) {
    const ctx = await asRole(studio, 'controller');
    await record(
      studio,
      'control-integrity',
      async (shot, page) => {
        await page.getByRole('tab', { name: 'Integrity checks' }).waitFor({ timeout: 20000 });
        await shot.hold(600);
        await shot.click(page.getByRole('tab', { name: 'Integrity checks' }), { ms: 800 });
        await shot.hold(600);
        await shot.click(page.getByRole('button', { name: 'Run checks' }), { ms: 800 });
        await page.getByText(/All 10 rules hold/).waitFor({ timeout: 60000 });
        await shot.hold(500);
        await shot.mark('verdict', page.getByText(/All 10 rules hold/), { pad: 60 });
        await shot.hold(1500);
        await shot.scroll(300, { ms: 1100 });
        await shot.hold(2600);
      },
      { ctx, url: `${studio.base}/console`, ready: settle },
    );
  },
};

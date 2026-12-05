/* Shots recorded while the exam is still ahead: the candidate's own pages, and the controller proving the allocation is reproducible. */
import { asRole } from '../lib.mjs';
import { record } from '../recorder.mjs';

const settle = async (page, ms = 700) => {
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(ms);
};

export const shots = {
  /** B1: the application is submitted; the roll number is what every later step refers to */
  async 'cand-application'(studio) {
    const ctx = await asRole(studio, 'candidate');
    await record(
      studio,
      'cand-application',
      async (shot, page) => {
        const main = page.locator('main');
        const roll = main.locator('section.pp-confirm p.roll');
        await shot.hold(900);
        await shot.point(roll, { ms: 900 });
        await shot.mark('roll', roll, { pad: 14 });
        await shot.hold(1600);
        await shot.scroll(330, { ms: 1200 });
        await shot.hold(2200);
      },
      { ctx, url: `${studio.base}/portal/application`, ready: settle },
    );
  },

  /** B2: the fee is paid once: one payment reference, one receipt */
  async 'cand-fee'(studio) {
    const ctx = await asRole(studio, 'candidate');
    await record(
      studio,
      'cand-fee',
      async (shot, page) => {
        const main = page.locator('main');
        const paid = main.getByText('Payment received', { exact: true }).first();
        await shot.hold(800);
        await shot.point(paid, { ms: 900 });
        await shot.mark('paid', paid, { pad: 18 });
        const ref = main.getByText(/Payment reference/).first();
        await shot.point(ref, { ms: 800, fx: 0.25 });
        await shot.mark('reference', ref, { pad: 8 });
        await shot.hold(1500);
        await shot.scroll(430, { ms: 1200 });
        await shot.hold(2000);
      },
      { ctx, url: `${studio.base}/portal/fee`, ready: settle },
    );
  },

  /** B4: the admit card and its QR code */
  async 'cand-card'(studio) {
    const ctx = await asRole(studio, 'candidate');
    await record(
      studio,
      'cand-card',
      async (shot, page) => {
        await page.locator('.ac-title').first().waitFor({ timeout: 20000 });
        await shot.hold(900);
        await shot.click(page.getByRole('button', { name: 'Show QR code' }), { ms: 900 });
        const dialog = page.getByRole('dialog');
        await dialog.waitFor();
        await shot.hold(600);
        await shot.mark('qrdialog', dialog, { pad: 4 });
        const qr = dialog.getByRole('img', { name: 'QR code for this admit card' });
        await shot.mark('qr', qr, { pad: 6 });
        await shot.point(qr, { ms: 700 });
        await shot.hold(2400);
        await shot.click(dialog.getByRole('button', { name: 'Close' }), { ms: 700 });
        await shot.hold(500);
        await shot.scroll(440, { ms: 1300 });
        await shot.mark('card', page.locator('.ac-frame').first(), { pad: 0 });
        await shot.hold(2200);
        await shot.scroll(420, { ms: 1300 });
        await shot.hold(1800);
      },
      { ctx, url: `${studio.base}/portal/admit-card`, ready: settle },
    );
  },

  /** invariant 3: the same input gives the same seats; the controller recomputes the run and compares the digests */
  async 'alloc-determinism'(studio) {
    const ctx = await asRole(studio, 'controller');
    await record(
      studio,
      'alloc-determinism',
      async (shot, page) => {
        const totals = page.getByText('Candidates seated', { exact: true });
        await shot.hold(900);
        await shot.point(totals, { ms: 900 });
        await shot.mark('seated', totals, { pad: 16 });
        await shot.hold(1100);
        await shot.click(page.getByRole('tab', { name: 'Runs and determinism' }), { ms: 800 });
        await shot.hold(800);
        await shot.click(page.getByRole('button', { name: 'Recompute and compare' }), { ms: 800 });
        const verdict = page.getByText('Identical: the same input gave the same output');
        await verdict.waitFor({ timeout: 30000 });
        await shot.hold(500);
        await shot.mark('verdict', verdict, { pad: 30 });
        await shot.mark('digests', page.getByText('STORED WITH THE RUN', { exact: false }).first(), { pad: 20 });
        await shot.point(verdict, { ms: 800, fx: 0.2 });
        await shot.hold(2600);
      },
      { ctx, url: `${studio.base}/console/allocation`, ready: settle },
    );
  },

  /** the admit card run finished: 1,514 of 1,514, and how fast */
  async 'cards-desk'(studio) {
    const ctx = await asRole(studio, 'controller');
    await record(
      studio,
      'cards-desk',
      async (shot, page) => {
        const done = page.getByText('1,514 of 1,514 cards').first();
        await done.waitFor({ timeout: 20000 });
        await shot.hold(900);
        await shot.point(done, { ms: 900 });
        await shot.mark('progress', done, { pad: 24 });
        await shot.hold(2600);
      },
      { ctx, url: `${studio.base}/console/cards`, ready: settle },
    );
  },
  /** anyone can check a card without signing in: the public page says it is genuine and current */
  async 'verify-card'(studio) {
    const cand = await asRole(studio, 'candidate');
    const probe = await cand.newPage();
    await probe.goto(`${studio.base}/portal/admit-card`, { waitUntil: 'domcontentloaded' });
    await probe.getByRole('button', { name: 'Show QR code' }).click();
    const code = (await probe.getByRole('dialog').locator('code').innerText()).trim();
    await cand.close();
    const ctx = await studio.newContext();
    await record(
      studio,
      'verify-card',
      async (shot, page) => {
        const field = page.getByPlaceholder('Paste link or code');
        await shot.hold(700);
        await shot.click(field, { ms: 800 });
        await shot.type(code, { base: 38 });
        await shot.hold(500);
        await shot.click(page.getByRole('button', { name: 'Check this card' }), { ms: 700 });
        const verdict = page.getByText(/genuine/i).first();
        await verdict.waitFor({ timeout: 20000 });
        await shot.hold(700);
        await shot.mark('result', page.locator('main'), { pad: 0 });
        await shot.hold(2600);
      },
      { ctx, url: `${studio.base}/verify`, ready: settle },
    );
  },
};

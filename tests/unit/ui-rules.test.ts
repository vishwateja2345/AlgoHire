import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALL_QUEUES, EVENTS } from '@ph/contracts';
import { EVENT_LABEL, QUEUE_LABEL, SERVICE_LABEL, humanise, queueLabel, serviceLabel, statusLabel } from '../../web/src/lib/labels';

/**
 * The web app is for candidates, officers and operators, not for engineers: no screen may show a queue name, a
 * service name, an event type or a raw status code. These checks keep that true as the platform grows, and pin the
 * few things the design rules ban outright (decorative motion, status dots, a scenarios panel).
 */
const root = path.resolve(import.meta.dirname, '../..');
const webSrc = path.join(root, 'web/src');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(css|tsx?)$/.test(p)) out.push(p);
  }
  return out;
}
const files = walk(webSrc);
const rel = (f: string): string => path.relative(root, f);
const read = (f: string): string => readFileSync(f, 'utf8');
const technical = /(^|\s)(q|jobs)\.|[a-z]\.[a-z]+\.|_[a-z]|[A-Z]_[A-Z]/;

describe('plain-language names', () => {
  it('every queue has a label, and no label reads like an identifier', () => {
    for (const q of ALL_QUEUES) {
      expect(QUEUE_LABEL[q.name], `no label for queue ${q.name}`).toBeTruthy();
      expect(queueLabel(q.name)).not.toMatch(technical);
    }
  });

  it('retry and failed-message queues are labelled through their parent queue', () => {
    const parent = ALL_QUEUES[0]!.name;
    expect(queueLabel(`${parent}.retry.5s`)).toContain(queueLabel(parent));
    expect(queueLabel(`${parent}.dlq`)).toContain('failed messages');
  });

  it('every event type has a label', () => {
    for (const type of Object.keys(EVENTS)) expect(EVENT_LABEL[type], `no label for event ${type}`).toBeTruthy();
  });

  it('every deployable component has a label', () => {
    const compose = read(path.join(root, 'compose.yaml')).split(/^volumes:/m)[0]!;
    const infra = new Set(['postgres', 'redis', 'rabbitmq', 'seaweedfs', 'build', 'tests', 'scenario', 'scenario-tests', 'loadtest']);
    const services = [...compose.matchAll(/^ {2}([a-z][a-z-]*):\s*$/gm)].map((m) => m[1]!).filter((n) => !infra.has(n));
    expect(services.length).toBeGreaterThan(15);
    for (const name of services) expect(SERVICE_LABEL[name], `no label for component ${name}`).toBeTruthy();
  });

  it('unknown names still come out as words', () => {
    expect(humanise('AWAITING_PAYMENT')).toBe('Awaiting payment');
    expect(humanise('jobs.cards.render')).toBe('Cards render');
    expect(serviceLabel('brand-new-worker')).not.toMatch(/-/);
    expect(statusLabel('SOME_NEW_STATE')).toBe('Some new state');
  });
});

describe('design rules', () => {
  const allowedMotion = new Set(['spin', 'ticker']);
  const interactionMotion: Record<string, string[]> = {
    'web/src/pages/public/verify.css': ['verify-sweep', 'verify-draw', 'verify-capture'],
    'web/src/pages/results/reveal.css': ['rv-spin'],
  };

  it('limits animations to loading, verification, result transitions and the notice ticker', () => {
    const bad: string[] = [];
    for (const f of files.filter((x) => x.endsWith('.css'))) {
      for (const m of read(f).matchAll(/@keyframes\s+([\w-]+)/g)) {
        if (!allowedMotion.has(m[1]!) && !interactionMotion[rel(f)]?.includes(m[1]!)) bad.push(`${rel(f)}: @keyframes ${m[1]}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('has no status dots, gradients or glow in component styles', () => {
    const bad: string[] = [];
    for (const f of files.filter((x) => x.endsWith('.css'))) {
      const css = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of css.matchAll(/(repeating-)?(linear|radial|conic)-gradient\(([^;]*)/g)) {
        if (!/mask-image/.test(css.slice(Math.max(0, m.index! - 40), m.index!))) bad.push(`${rel(f)}: ${m[0].slice(0, 60)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('never renders a status dot element', () => {
    const bad = files
      .filter((f) => f.endsWith('.tsx'))
      .filter((f) => /className=(["'`{][^>]*)\bdot\b/.test(read(f)))
      .map(rel);
    expect(bad).toEqual([]);
  });

  it('has no scenarios panel in the control room', () => {
    const bad = files.filter((f) => /scenarios?-data|ScenariosPanel/.test(read(f))).map(rel);
    expect(bad).toEqual([]);
  });

  it('has no hand-drawn document effects', () => {
    const bad = files.filter((f) => /RubberStamp|MarkerCircle|Confetti|Sunburst/.test(read(f))).map(rel);
    expect(bad).toEqual([]);
  });
});

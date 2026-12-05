/* Seeded randomness for the audio builder. Nothing in demo/tools/audio reads the clock or Math.random: the same inputs give the same bytes. */

/** 32-bit hash of any list of strings and numbers (FNV-1a with a murmur finaliser) */
export function hash32(...parts) {
  let h = 0x811c9dc5;
  const s = parts.join('\u0001');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** mulberry32: small, fast, good enough for music and noise. Returns an object with the helpers the generators use. */
export function rng(seed) {
  let a = seed >>> 0 || 0x9e3779b9;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r = {
    next,
    /** uniform in [a, b) (or [0, a) with one argument) */
    range: (lo, hi) => (hi === undefined ? next() * lo : lo + next() * (hi - lo)),
    /** uniform in [-1, 1) */
    bi: () => next() * 2 - 1,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p) => next() < p,
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    /** index chosen with the given weights */
    weighted: (weights) => {
      let sum = 0;
      for (const w of weights) sum += w;
      let x = next() * sum;
      for (let i = 0; i < weights.length; i++) {
        x -= weights[i];
        if (x < 0) return i;
      }
      return weights.length - 1;
    },
    /** approximately normal, mean 0, sd 1 (sum of four uniforms) */
    gauss: () => (next() + next() + next() + next() - 2) * 1.7320508,
    shuffle: (arr) => {
      const out = arr.slice();
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
  };
  return r;
}

/** white-noise source for hot loops: xorshift32, output in [-1, 1) */
export class Noise {
  constructor(seed) {
    this.s = (seed >>> 0) || 0x1234567;
  }
  next() {
    let x = this.s;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.s = x;
    return x / 2147483648 - 1;
  }
}

export const chapter = {
  id: 'open',
  part: 'Introduction',
  segments: [
    {
      id: 'open',
      kind: 'open',
      dur: 7.5,
      title: 'One portal. Eleven desks.',
      lede: 'Every sign-in page, every desk, and the real numbers behind them.',
      tilesAt: 1.1,
      tilesEvery: 0.48,
      sayAt: 0.3,
      sfx: [{ t: 0.15, kind: 'hit', gain: 0.5 }, ...Array.from({ length: 12 }, (_, i) => ({ t: 1.1 + i * 0.48, kind: 'pop', gain: 0.3 }))],
    },
  ],
};

import { PNG } from 'pngjs';
import { sha256 } from '@ph/kernel';
import type { Logger, ObjectStore } from '@ph/kernel';
import { AVATAR_COUNT, avatarKey } from './generator';
import type { AvatarRef } from './generator';
import { PHOTO_BUCKET } from './photo';

/**
 * The 32 stand-in passport photos seeded applicants point at (`photos/seed/avatar-<n>.png`, version 1).
 * Procedurally drawn, so the bytes (and their sha256) are identical on every replica and every run.
 */

const W = 96;
const H = 128;
type Rgb = [number, number, number];

const BACKGROUNDS: Rgb[] = [
  [214, 226, 238],
  [233, 226, 210],
  [220, 232, 222],
  [236, 220, 220],
  [226, 222, 238],
  [240, 236, 220],
  [208, 222, 230],
  [229, 229, 229],
];
const SKIN: Rgb[] = [
  [233, 190, 156],
  [214, 160, 120],
  [176, 120, 84],
  [132, 88, 60],
];
const HAIR: Rgb[] = [
  [28, 24, 22],
  [52, 38, 30],
  [82, 62, 46],
  [112, 112, 118],
];
const SHIRT: Rgb[] = [
  [38, 52, 98],
  [120, 38, 38],
  [44, 92, 74],
  [150, 124, 54],
  [64, 64, 70],
  [236, 236, 232],
  [92, 54, 112],
  [30, 96, 120],
];

function fill(png: PNG, x0: number, y0: number, x1: number, y1: number, c: Rgb): void {
  for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
      const i = (y * W + x) * 4;
      png.data[i] = c[0];
      png.data[i + 1] = c[1];
      png.data[i + 2] = c[2];
      png.data[i + 3] = 255;
    }
  }
}

function ellipse(png: PNG, cx: number, cy: number, rx: number, ry: number, c: Rgb): void {
  for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y++) {
    for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x++) {
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) fill(png, x, y, x + 1, y + 1, c);
    }
  }
}

export function renderAvatar(n: number): Buffer {
  const png = new PNG({ width: W, height: H });
  const skin = SKIN[(n >> 3) & 3]!;
  const hair = HAIR[(n * 5 + (n >> 2)) % 4]!;
  fill(png, 0, 0, W, H, BACKGROUNDS[n % 8]!);
  ellipse(png, W / 2, H + 14, 46, 44, SHIRT[(n * 3 + (n >> 3)) % 8]!); // shoulders
  fill(png, W / 2 - 8, 76, W / 2 + 8, 96, skin); // neck
  ellipse(png, W / 2, 52, 23, 30, skin); // head
  ellipse(png, W / 2, 34 - (n % 3), 25, 17 + (n % 4), hair); // hair
  fill(png, W / 2 - 25, 34, W / 2 - 20, 54 + (n % 5) * 2, hair); // sideburns
  fill(png, W / 2 + 20, 34, W / 2 + 25, 54 + (n % 5) * 2, hair);
  ellipse(png, W / 2 - 9, 52, 2.4, 2.4, [34, 28, 26]); // eyes
  ellipse(png, W / 2 + 9, 52, 2.4, 2.4, [34, 28, 26]);
  fill(png, W / 2 - 6, 68, W / 2 + 6, 70, [122, 62, 56]); // mouth
  return PNG.sync.write(png, { colorType: 2, inputColorType: 6, deflateLevel: 9 });
}

export interface Avatar extends AvatarRef {
  n: number;
  png: Buffer;
}

let built: Avatar[] | null = null;
export function buildAvatars(): Avatar[] {
  built ??= Array.from({ length: AVATAR_COUNT }, (_, n) => {
    const png = renderAvatar(n);
    return { n, key: avatarKey(n), png, sha256: sha256(png) };
  });
  return built;
}

const ensured = new WeakMap<object, Promise<AvatarRef[]>>();

/**
 * Makes sure all avatar objects exist and returns their (key, sha256) table. An object that is already there is never
 * overwritten and its own bytes decide the sha256, so the table always describes what is really in the bucket.
 */
export function ensureAvatars(store: ObjectStore, log?: Logger): Promise<AvatarRef[]> {
  let p = ensured.get(store);
  if (!p) {
    p = (async () => {
      const refs: AvatarRef[] = [];
      for (const a of buildAvatars()) {
        if (await store.exists(PHOTO_BUCKET, a.key)) {
          refs.push({ key: a.key, sha256: sha256(await store.get(PHOTO_BUCKET, a.key)) });
        } else {
          await store.put(PHOTO_BUCKET, a.key, a.png, 'image/png');
          refs.push({ key: a.key, sha256: a.sha256 });
        }
      }
      log?.info({ avatars: refs.length }, 'seed avatars ready');
      return refs;
    })();
    ensured.set(store, p);
    p.catch(() => ensured.delete(store)); // a failed attempt must not be remembered
  }
  return p;
}

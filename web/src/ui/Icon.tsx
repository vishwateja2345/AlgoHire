import type { SVGProps } from 'react';

const C = (cx: number, cy: number, r: number): string => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
const R = (x: number, y: number, w: number, h: number, r = 2): string =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z`;

const P = {
  'arrow-right': 'M5 12h14M13 6l6 6-6 6',
  'arrow-left': 'M19 12H5M11 6l-6 6 6 6',
  'arrow-up': 'M12 19V5M6 11l6-6 6 6',
  'arrow-down': 'M12 5v14M6 13l6 6 6-6',
  'arrow-up-right': 'M7 17L17 7M8 7h9v9',
  'chevron-down': 'M6 9l6 6 6-6',
  'chevron-up': 'M6 15l6-6 6 6',
  'chevron-right': 'M9 6l6 6-6 6',
  'chevron-left': 'M15 6l-6 6 6 6',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  'check-circle': `${C(12, 12, 9)}M8 12.5l3 3 5-6`,
  'x-circle': `${C(12, 12, 9)}M9 9l6 6M15 9l-6 6`,
  x: 'M6 6l12 12M18 6L6 18',
  menu: 'M4 7h16M4 12h16M4 17h16',
  search: `${C(11, 11, 6.5)}M16 16l4.5 4.5`,
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  upload: 'M12 16V5M7 9l5-5 5 5M5 20h14',
  print: `M7 9V4h10v5M7 17H5a1 1 0 01-1-1v-6a1 1 0 011-1h14a1 1 0 011 1v6a1 1 0 01-1 1h-2M7 14h10v6H7z`,
  file: 'M6 3h8l5 5v13H6zM14 3v5h5',
  'file-text': 'M6 3h8l5 5v13H6zM14 3v5h5M9 13h6M9 17h6M9 9h2',
  user: `${C(12, 8, 4)}M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7`,
  users: `${C(9, 8, 3.5)}M2.5 20c0-3.8 2.9-6 6.5-6s6.5 2.2 6.5 6M16 4.8a3.5 3.5 0 010 6.4M18 14.4c2.2.7 3.5 2.6 3.5 5.6`,
  lock: `${R(5, 11, 14, 10)}M8 11V8a4 4 0 018 0v3M12 15v2`,
  unlock: `${R(5, 11, 14, 10)}M8 11V8a4 4 0 017.5-2M12 15v2`,
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  'shield-check': 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM8.5 12l2.5 2.5L16 9.5',
  bell: 'M6 16v-5a6 6 0 1112 0v5l2 2H4zM10 21h4',
  calendar: `${R(4, 5, 16, 16)}M4 10h16M8 3v4M16 3v4`,
  clock: `${C(12, 12, 9)}M12 7v5l3 2`,
  'map-pin': `M12 21s7-6.2 7-11a7 7 0 10-14 0c0 4.8 7 11 7 11z${C(12, 10, 2.5)}`,
  building: 'M5 21V4h9v17M14 9h5v12M9 8h1M9 12h1M9 16h1M3 21h18',
  landmark: 'M3 9l9-5 9 5zM5 10v8M9 10v8M15 10v8M19 10v8M3 21h18',
  phone: 'M5 4h4l2 5-2.5 1.5a11 11 0 005 5L15 13l5 2v4a2 2 0 01-2 2A16 16 0 013 6a2 2 0 012-2z',
  mail: `${R(3, 5, 18, 14)}M3 7l9 6 9-6`,
  info: `${C(12, 12, 9)}M12 11v6M12 7.6h.01`,
  alert: 'M12 3l10 18H2zM12 10v5M12 18h.01',
  'alert-circle': `${C(12, 12, 9)}M12 7v6M12 16.6h.01`,
  help: `${C(12, 12, 9)}M9.5 9.5a2.5 2.5 0 114 2c-1 .7-1.5 1.2-1.5 2.5M12 17h.01`,
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5',
  refresh: 'M20 11a8 8 0 00-14.5-3.5L4 9M4 4v5h5M4 13a8 8 0 0014.5 3.5L20 15M20 20v-5h-5',
  undo: 'M4 4v6h6M4 10a8 8 0 112 6',
  eye: `M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z${C(12, 12, 3)}`,
  'eye-off': 'M3 3l18 18M10.6 5.2A9.6 9.6 0 0112 5c6.5 0 10 7 10 7a17 17 0 01-3.2 4M6.4 6.5A17 17 0 002 12s3.5 7 10 7c1.5 0 2.8-.4 4-1M9.9 9.9a3 3 0 004.2 4.2',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  rss: 'M5 19.5h.01M4 11a9 9 0 019 9M4 4a16 16 0 0116 16',
  globe: `${C(12, 12, 9)}M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18`,
  award: `${C(12, 9, 6)}M8.5 14L7 22l5-3 5 3-1.5-8`,
  trophy: 'M7 4h10v5a5 5 0 01-10 0zM7 6H4v1a3 3 0 003 3M17 6h3v1a3 3 0 01-3 3M12 14v4M8 21h8M10 18h4',
  book: 'M5 4h11a3 3 0 013 3v13H8a3 3 0 01-3-3zM5 17a3 3 0 013-3h11',
  clipboard: 'M9 4h6v3H9zM7 5H6a1 1 0 00-1 1v14a1 1 0 001 1h12a1 1 0 001-1V6a1 1 0 00-1-1h-1M9 12h6M9 16h4',
  'credit-card': `${R(3, 6, 18, 13)}M3 10h18M7 15h3`,
  wallet: 'M4 7a2 2 0 012-2h11v3M4 7v11a2 2 0 002 2h14v-4M4 7h14a2 2 0 012 2v3M20 12h-4a2 2 0 100 4h4z',
  receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2M14 18h2v2M18 18h2v2',
  scan: 'M4 8V5a1 1 0 011-1h3M16 4h3a1 1 0 011 1v3M20 16v3a1 1 0 01-1 1h-3M8 20H5a1 1 0 01-1-1v-3M4 12h16',
  camera: `M4 8h3l2-3h6l2 3h3v11H4z${C(12, 13, 3.5)}`,
  image: `${R(3, 5, 18, 14)}${C(8.5, 10, 1.5)}M3 17l5-5 4 4 3-3 6 6`,
  key: `${C(8, 15, 4)}M11 12l9-9M16 7l3 3M14 9l2 2`,
  scale: 'M12 4v16M8 20h8M4 7h16M6.5 7L3.5 14a3 3 0 006 0zM17.5 7l-3 7a3 3 0 006 0z',
  gavel: 'M13 4l6 6-3 3-6-6zM9.5 8.5l-6 6 3 3 6-6M14 17l4 4M3 21h8',
  chart: 'M4 20V4M4 20h16M8 16v-5M12 16V8M16 16v-8',
  sliders: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 5v4M6 15v4',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  server: `${R(3, 4, 18, 7, 1.5)}${R(3, 13, 18, 7, 1.5)}M7 7.5h.01M7 16.5h.01`,
  database: 'M4 6c0 1.7 3.6 3 8 3s8-1.3 8-3-3.6-3-8-3-8 1.3-8 3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  layers: 'M12 3l9 5-9 5-9-5zM3 12.5l9 5 9-5M3 17l9 5 9-5',
  zap: 'M13 2L4 14h7l-1 8 9-12h-7z',
  play: 'M7 4l13 8-13 8z',
  pause: 'M8 5v14M16 5v14',
  send: 'M21 3L3 11l7 3 3 7zM10 14l5-5',
  home: 'M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10',
  'log-out': 'M10 4H5a1 1 0 00-1 1v14a1 1 0 001 1h5M15 8l4 4-4 4M19 12H9',
  'log-in': 'M14 4h5a1 1 0 011 1v14a1 1 0 01-1 1h-5M9 8l-4 4 4 4M5 12h10',
  filter: 'M4 5h16l-6 8v6l-4-2v-4z',
  link: 'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1',
  copy: `${R(8, 8, 12, 12)}M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2`,
  flag: 'M5 21V4M5 4h11l-2 4 2 4H5',
  star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z',
  sparkle: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z',
  ticket: 'M3 8a2 2 0 012-2h14a2 2 0 012 2v2a2 2 0 000 4v2a2 2 0 01-2 2H5a2 2 0 01-2-2v-2a2 2 0 000-4zM14 6v2M14 11v2M14 16v2',
  'id-card': `${R(3, 5, 18, 14)}${C(9, 11, 2)}M6 16c.5-2 2-2.5 3-2.5s2.5.5 3 2.5M14 10h4M14 14h3`,
  megaphone: 'M4 10v4a1 1 0 001 1h3l8 4V5L8 9H5a1 1 0 00-1 1zM19 9a4 4 0 010 6',
  headset: 'M4 14v-2a8 8 0 0116 0v2M4 14h3v5H5a1 1 0 01-1-1zM20 14h-3v5h2a1 1 0 001-1zM17 19c0 1.5-2 2-5 2',
  hash: 'M5 9h14M5 15h14M10 4L8 20M16 4l-2 16',
  table: `${R(3, 5, 18, 14, 1)}M3 10h18M9 5v14`,
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  inbox: 'M4 13l2-8h12l2 8v6H4zM4 13h5l1 2h4l1-2h5',
  grid: `${R(4, 4, 7, 7, 1)}${R(13, 4, 7, 7, 1)}${R(4, 13, 7, 7, 1)}${R(13, 13, 7, 7, 1)}`,
  target: `${C(12, 12, 9)}${C(12, 12, 5)}${C(12, 12, 1)}`,
  tag: 'M3 12V4h8l10 10-8 8zM7.5 8h.01',
  hourglass: 'M6 3h12M6 21h12M7 3c0 5 5 6 5 9s-5 4-5 9M17 3c0 5-5 6-5 9s5 4 5 9',
  'trending-up': 'M3 17l6-6 4 4 8-8M15 7h6v6',
  'trending-down': 'M3 7l6 6 4-4 8 8M15 17h6v-6',
  smartphone: `${R(7, 3, 10, 18)}M11 18h2`,
  message: 'M4 5h16v11H9l-5 4zM8 9h8M8 12h5',
  pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v8',
  cpu: `${R(6, 6, 12, 12)}M9 9h6v6H9zM9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4`,
  wifi: 'M2 9a15 15 0 0120 0M5 12.5a10 10 0 0114 0M8.5 16a5 5 0 017 0M12 19.5h.01',
  fingerprint: 'M12 11v3a5 5 0 01-1 3M8 11a4 4 0 018 0v2a9 9 0 01-1.5 5M5 12a7 7 0 0114 0c0 2-.3 3.6-.8 5M12 7a4 4 0 00-4 4M9 21a8 8 0 001.3-3',
  'file-check': 'M6 3h8l5 5v13H6zM14 3v5h5M9 15l2 2 4-4',
  'file-warning': 'M6 3h8l5 5v13H6zM14 3v5h5M12 12v4M12 18.5h.01',
  history: 'M4 12a8 8 0 108-8 8 8 0 00-6 2.7L4 9M4 4v5h5M12 8v4l3 2',
  radio: `${C(12, 12, 2)}M7.8 7.8a6 6 0 000 8.4M16.2 7.8a6 6 0 010 8.4M4.9 4.9a10 10 0 000 14.2M19.1 4.9a10 10 0 010 14.2`,
  mountain: 'M2 20l7-12 4 6 3-4 6 10zM9 8l2 3',
  sun: `${C(12, 12, 4)}M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4`,
  contrast: `${C(12, 12, 9)}M12 3v18M12 3a9 9 0 010 18z`,
  type: 'M5 6V4h14v2M12 4v16M9 20h6',
  languages: 'M3 5h8M7 3v2M5 9c1.5 3 4 5 6 6M10 9c-1 3-3 5-7 7M13 20l4-9 4 9M14.5 17h5',
  more: `${C(5, 12, 1)}${C(12, 12, 1)}${C(19, 12, 1)}`,
  'shield-alert': 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM12 8.5v4M12 15.5h.01',
  swap: 'M4 8h13M13 4l4 4-4 4M20 16H7M11 12l-4 4 4 4',
  'user-check': `${C(9, 8, 4)}M2 21c0-4 3-6.5 7-6.5s7 2.5 7 6.5M16 11l2 2 4-4`,
  school: 'M2 9l10-5 10 5-10 5zM6 11.5V17c0 1.5 2.7 3 6 3s6-1.5 6-3v-5.5M22 9v6',
} as const;

export type IconName = keyof typeof P;

interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name' | 'stroke'> {
  name: IconName;
  size?: number;
  title?: string;
  stroke?: number;
}

/** Hand-set 24px stroke glyphs, one weight everywhere, so the whole portal reads as one document. */
export function Icon({ name, size = 18, title, stroke = 1.8, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      <path d={P[name]} />
    </svg>
  );
}

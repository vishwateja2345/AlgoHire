import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as RPointerEvent } from 'react';
import { apiBlob } from '../../../lib/api';
import { saveBlob } from '../../../lib/download';
import { useBlobUrl } from '../../../lib/hooks';
import { useToast } from '../../../lib/toast';
import { Btn } from '../../../ui/comp';
import { Icon } from '../../../ui/Icon';
import { PanelError } from '../kit';

export interface FocusRect {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface View {
  k: number;
  x: number;
  y: number;
}
const MIN_K = 0.1;
const MAX_K = 8;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * An authenticated image with zoom and pan and no library: wheel or buttons to zoom, drag or arrow buttons to pan,
 * double-click toggles fit / 100 %. When the image is the standard sheet, `focus` outlines the question being transcribed
 * and the view follows it, so the reviewer's eyes and the grid cursor stay on the same row.
 */
export function SheetViewer({ title, path, filename, focus, follow = true, hint, initialZoom }: { title: string; path: string | null; filename: string; focus?: FocusRect | null; follow?: boolean; hint?: string; initialZoom?: number }) {
  const { url, error, loading, type } = useBlobUrl(path);
  const toast = useToast();
  const stage = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [view, setView] = useState<View>({ k: 1, x: 0, y: 0 });
  const [fitted, setFitted] = useState(true);
  const [broken, setBroken] = useState(false);
  const drag = useRef<{ id: number; sx: number; sy: number; vx: number; vy: number } | null>(null);

  const notImage = !!type && !type.startsWith('image/');
  useEffect(() => {
    setNat(null);
    setBroken(false);
    setFitted(true);
  }, [url]);

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setBox({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [url, notImage]);

  const bound = useCallback(
    (v: View): View => {
      if (!nat) return v;
      const iw = nat.w * v.k;
      const ih = nat.h * v.k;
      const slack = 36;
      const x = iw <= box.w ? clamp(v.x, (box.w - iw) / 2 - slack, (box.w - iw) / 2 + slack) : clamp(v.x, box.w - iw - slack, slack);
      const y = ih <= box.h ? clamp(v.y, (box.h - ih) / 2 - slack, (box.h - ih) / 2 + slack) : clamp(v.y, box.h - ih - slack, slack);
      return { k: v.k, x, y };
    },
    [nat, box.w, box.h],
  );

  const fitTo = useCallback(
    (mode: 'contain' | 'width'): void => {
      if (!nat || !box.w || !box.h) return;
      const k = mode === 'width' ? box.w / nat.w : Math.min(box.w / nat.w, box.h / nat.h);
      const kk = clamp(k, MIN_K, MAX_K);
      setView({ k: kk, x: (box.w - nat.w * kk) / 2, y: mode === 'width' ? 0 : (box.h - nat.h * kk) / 2 });
      setFitted(mode === 'contain');
    },
    [nat, box.w, box.h],
  );
  // keep the whole sheet in view until the reviewer zooms
  useEffect(() => {
    if (fitted) fitTo('contain');
  }, [fitted, fitTo]);

  const zoomAt = useCallback(
    (factor: number, cx = box.w / 2, cy = box.h / 2): void => {
      setFitted(false);
      setView((v) => {
        const k = clamp(v.k * factor, MIN_K, MAX_K);
        const r = k / v.k;
        return bound({ k, x: cx - (cx - v.x) * r, y: cy - (cy - v.y) * r });
      });
    },
    [bound, box.w, box.h],
  );
  const panBy = useCallback(
    (dx: number, dy: number): void => {
      setFitted(false);
      setView((v) => bound({ ...v, x: v.x + dx, y: v.y + dy }));
    },
    [bound],
  );

  // wheel zoom needs a non-passive listener so the page does not scroll with it
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt, url]);

  // follow the question being transcribed
  useEffect(() => {
    if (!follow || !focus || !nat || fitted) return;
    setView((v) => {
      const top = focus.y * v.k + v.y;
      const bottom = (focus.y + focus.h) * v.k + v.y;
      const left = focus.x * v.k + v.x;
      const right = (focus.x + focus.w) * v.k + v.x;
      let { x, y } = v;
      const m = 28;
      if (top < m) y += m - top;
      else if (bottom > box.h - m) y -= bottom - (box.h - m);
      if (left < m) x += m - left;
      else if (right > box.w - m) x -= right - (box.w - m);
      return x === v.x && y === v.y ? v : bound({ k: v.k, x, y });
    });
  }, [focus?.x, focus?.y, follow, fitted, nat, box.w, box.h, bound]); // eslint-disable-line react-hooks/exhaustive-deps

  const onDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
  };
  const onMove = (e: RPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    setFitted(false);
    setView((v) => bound({ ...v, x: d.vx + (e.clientX - d.sx), y: d.vy + (e.clientY - d.sy) }));
  };
  const onUp = (e: RPointerEvent<HTMLDivElement>) => {
    if (drag.current?.id === e.pointerId) drag.current = null;
  };

  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = 70;
    const k = e.key;
    if (k === '+' || k === '=') zoomAt(1.25);
    else if (k === '-' || k === '_') zoomAt(0.8);
    else if (k === '0') fitTo('contain');
    else if (k === 'ArrowLeft') panBy(step, 0);
    else if (k === 'ArrowRight') panBy(-step, 0);
    else if (k === 'ArrowUp') panBy(0, step);
    else if (k === 'ArrowDown') panBy(0, -step);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const download = async () => {
    if (!path) return;
    try {
      const r = await apiBlob(path);
      saveBlob(r.blob, r.filename ?? filename);
    } catch (e) {
      toast.error(e, 'Could not download the file');
    }
  };

  const pct = Math.round(view.k * 100);
  return (
    <figure className="wb-view" aria-label={title}>
      <figcaption>
        <b>{title}</b>
        <span className="wb-zoom" aria-live="polite">
          {nat ? `${pct}%` : ''}
        </span>
        {nat ? (
          <span className="wb-tools" role="group" aria-label="Zoom and pan">
            <button type="button" aria-label="Zoom out" title="Zoom out (−)" onClick={() => zoomAt(0.8)}>
              <Icon name="minus" size={15} />
            </button>
            <button type="button" aria-label="Zoom in" title="Zoom in (+)" onClick={() => zoomAt(1.25)}>
              <Icon name="plus" size={15} />
            </button>
            <button type="button" onClick={() => fitTo('contain')} title="Whole sheet (0)">
              Fit
            </button>
            <button type="button" onClick={() => fitTo('width')} title="Fill the width, scroll down the sheet">
              Width
            </button>
            <button
              type="button"
              onClick={() => {
                setFitted(false);
                zoomAt(1 / view.k);
              }}
              title="Actual size"
            >
              100%
            </button>
            <span className="wb-pad" role="group" aria-label="Pan">
              <button type="button" aria-label="Pan left" onClick={() => panBy(90, 0)}>
                <Icon name="arrow-left" size={14} />
              </button>
              <button type="button" aria-label="Pan up" onClick={() => panBy(0, 90)}>
                <Icon name="arrow-up" size={14} />
              </button>
              <button type="button" aria-label="Pan down" onClick={() => panBy(0, -90)}>
                <Icon name="arrow-down" size={14} />
              </button>
              <button type="button" aria-label="Pan right" onClick={() => panBy(-90, 0)}>
                <Icon name="arrow-right" size={14} />
              </button>
            </span>
          </span>
        ) : null}
      </figcaption>

      {!path ? (
        <div className="wb-stage wb-empty">No image to show.</div>
      ) : error ? (
        <div className="wb-stage wb-empty">
          <PanelError error={error} service="Sheet images" missing="There is no image for this sheet." />
        </div>
      ) : loading || !url ? (
        <div className="wb-stage wb-empty" role="status">
          <span className="spinner" /> <span className="muted">Fetching the image…</span>
        </div>
      ) : notImage || broken ? (
        <div className="wb-stage wb-empty wb-damaged">
          <b>This file cannot be shown as an image</b>
          <p>The bytes are not a readable image ({type || 'unknown type'}). That is what a damaged upload looks like; nothing here can be transcribed.</p>
          <Btn size="sm" variant="outline" onClick={() => void download()}>
            Download the raw file
          </Btn>
        </div>
      ) : (
        <div
          ref={stage}
          className="wb-stage"
          tabIndex={0}
          role="application"
          aria-label={`${title}: arrow keys pan, plus and minus zoom, 0 fits the sheet`}
          onKeyDown={onKey}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onDoubleClick={() => (fitted ? zoomAt(1 / view.k) : fitTo('contain'))}
          style={{ ['--k' as string]: view.k }}
        >
          <div className="wb-layer" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`, width: nat?.w, height: nat?.h }}>
            <img
              src={url}
              alt={`Scanned answer sheet: ${title}`}
              draggable={false}
              onLoad={(e) => {
                setNat({ w: e.currentTarget.naturalWidth || 600, h: e.currentTarget.naturalHeight || 1100 });
                // a sheet that is being copied is shown at the size it is read at, and the view then follows the question in hand
                if (initialZoom) {
                  setFitted(false);
                  setView({ k: initialZoom, x: 8, y: 8 });
                }
              }}
              onError={() => setBroken(true)}
            />
            {focus && nat && nat.w === 600 && nat.h === 1100 ? <i className="wb-focus" style={{ left: focus.x, top: focus.y, width: focus.w, height: focus.h }} /> : null}
          </div>
        </div>
      )}
      {hint ? <p className="wb-hint">{hint}</p> : null}
    </figure>
  );
}

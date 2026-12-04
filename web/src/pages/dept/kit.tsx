import { useId } from 'react';
import { useTechnicalNames } from '../../lib/labels';

/** The one switch that reveals integration details (raw messages, header names, ids, request paths) for the department's own developers. Off by default; the same preference the control room uses. */
export function TechSwitch() {
  const [on, set] = useTechnicalNames();
  const id = useId();
  return (
    <label className="tech-switch" htmlFor={id}>
      <input id={id} type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} />
      Show technical details
    </label>
  );
}

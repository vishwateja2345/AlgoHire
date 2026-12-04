import { useState } from 'react';
import { useApi, useDebounced } from '../../../lib/hooks';
import { districtName } from '../../../lib/reference';
import { Alert, Field } from '../../../ui/comp';
import { SearchBox } from '../kit';

interface CentreOption {
  centreId: string;
  name: string;
  district: string;
}

export function CentrePicker({ examId, value, onChange }: { examId: string; value: string; onChange: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const search = useDebounced(query.trim(), 220);
  const pending = search !== query.trim();
  const params = new URLSearchParams({ status: 'ACTIVE', q: search, limit: '30' });
  const centres = useApi<{ items: CentreOption[] }>(pending ? null : `/api/v1/exams/${encodeURIComponent(examId)}/allocation/centres?${params}`);
  const loading = pending || centres.loading || centres.refreshing;
  const items = loading ? [] : centres.data?.items ?? [];

  return (
    <>
      <SearchBox block label="Find an exam centre" placeholder="Search by ID, name, district or address" value={query} onChange={(next) => {
        setQuery(next.slice(0, 120));
        onChange('');
      }} />
      <Field label="Exam centre" required>
        {(id) => (
          <select id={id} value={value} required disabled={loading || !!centres.error} onChange={(e) => onChange(e.target.value)}>
            <option value="">Select an exam centre</option>
            {items.map((item) => (
              <option key={item.centreId} value={item.centreId}>{item.centreId} · {item.name} · {districtName(item.district)}</option>
            ))}
          </select>
        )}
      </Field>
      {centres.error ? (
        <Alert tone="bad">Couldn’t load exam centres. <button type="button" className="linkbtn" onClick={() => void centres.reload()}>Try again</button>.</Alert>
      ) : null}
      <span className="muted small" role="status">
        {loading ? 'Finding exam centres…' : centres.data?.items.length === 0 ? 'No active centres match this search.' : items.length === 30 ? 'Showing up to 30 centres. Search to narrow the list.' : ''}
      </span>
    </>
  );
}

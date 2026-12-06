'use client';
import { useEffect, useState } from 'react';
import { loadDevelopmentEnvironment } from '../lib/aidenClient';
import type { DevelopmentEnvironment } from '../../core/v4/workbench/developmentEnvironment';
import { ProductButton } from './ProductUI';
export function DevelopmentPrerequisites() {
  const [snapshot, setSnapshot] = useState<DevelopmentEnvironment | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setSnapshot(null); setError(false);
    void loadDevelopmentEnvironment().then(value => { if (current) setSnapshot(value); })
      .catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [revision]);
  return <section aria-label="Development prerequisites">
    <h3>Development prerequisites</h3>
    <p>Checks only PATH and registered build tools. It does not open your projects, read credentials or install anything. These tools are optional unless your task needs them.</p>
    {!snapshot && <p role="status">{error ? 'Environment check unavailable. Retry when Aiden is connected.' : 'Checking installed tools…'}</p>}
    {snapshot?.prerequisites.map(item => <div key={item.id} className="product-footnote">
      <strong>{item.title} · {item.installed ? 'Installed; task compatibility not tested' : item.discovered ? 'Discovered; requirements missing' : 'Not discovered'}</strong>
      <p>{item.detail}</p>{item.guidance && <p>{item.guidance}</p>}
    </div>)}
    <ProductButton disabled={!snapshot && !error} onClick={() => setRevision(v => v + 1)}>Recheck tools</ProductButton>
  </section>;
}

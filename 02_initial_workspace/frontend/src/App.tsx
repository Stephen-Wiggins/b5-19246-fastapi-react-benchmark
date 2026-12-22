import { useEffect, useState } from "react";

const API_BASE = (window as any).__API_BASE__ || (import.meta as any).env?.VITE_API_BASE || "";

export default function App() {
  const [items, setItems] = useState<Array<{ id: string; name: string; spent_cents: number; cap_cents: number }>>([]);
  useEffect(() => {
    fetch(`${API_BASE}/api/v1/workspaces`).then((r) => r.json()).then((d) => setItems(d.workspaces || [])).catch(() => {});
  }, []);
  return (
    <div>
      <header className="hdr"><strong>QuotaGuard Starter</strong></header>
      <main className="wrap">
        <div className="grid">
          {items.map((w) => (
            <div key={w.id} className="card"><h3>{w.id}</h3><p>{w.name}: {w.spent_cents} / {w.cap_cents}</p></div>
          ))}
        </div>
      </main>
    </div>
  );
}

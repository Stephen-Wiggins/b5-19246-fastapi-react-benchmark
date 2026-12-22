import React, { useCallback, useEffect, useState } from "react";

interface Workspace {
  id: string;
  name: string;
  cap_cents: number;
  spent_cents: number;
  remaining_cents: number;
  frozen: boolean;
}

const getApiBase = () => (window as any).__API_BASE__ || (import.meta as any).env?.VITE_API_BASE || "";

export default function App() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [newId, setNewId] = useState("");
  const [newName, setNewName] = useState("");
  const [newCap, setNewCap] = useState("25000");

  const [chargeWs, setChargeWs] = useState("WS-CORE-101");
  const [chargeAmt, setChargeAmt] = useState("500");
  const [chargeLabel, setChargeLabel] = useState("inference-batch");
  const [idemKey, setIdemKey] = useState("");

  const load = useCallback(async () => {
    const r = await fetch(`${getApiBase()}/api/v1/workspaces`);
    if (!r.ok) throw new Error("Failed loading workspaces");
    const data = await r.json();
    setWorkspaces(data.workspaces || []);
  }, []);

  useEffect(() => {
    load().catch((e) => setError(String(e)));
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const r = await fetch(`${getApiBase()}/api/v1/workspaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: newId.trim(), name: newName.trim(), cap_cents: Number(newCap) }),
    });
    if (!r.ok) {
      const b = await r.json().catch(() => ({}));
      setError(b.detail || `Create failed (${r.status})`);
      return;
    }
    setNewId("");
    setNewName("");
    await load();
  };

  const handleCharge = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (idemKey.trim()) headers["Idempotency-Key"] = idemKey.trim();
    const r = await fetch(`${getApiBase()}/api/v1/workspaces/${encodeURIComponent(chargeWs)}/charge`, {
      method: "POST",
      headers,
      body: JSON.stringify({ amount_cents: Number(chargeAmt), key_label: chargeLabel.trim() || "default" }),
    });
    if (!r.ok) {
      const b = await r.json().catch(() => ({}));
      setError(b.detail || `Charge rejected (${r.status})`);
      return;
    }
    await load();
  };

  const toggleFrozen = async (ws: Workspace) => {
    setError(null);
    const r = await fetch(`${getApiBase()}/api/v1/workspaces/${encodeURIComponent(ws.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ frozen: !ws.frozen }),
    });
    if (!r.ok) {
      const b = await r.json().catch(() => ({}));
      setError(b.detail || "Update failed");
      return;
    }
    await load();
  };

  return (
    <div>
      <header className="hdr">
        <strong>QuotaGuard Spend Console</strong>
        <a className="btn-sec" href={`${getApiBase()}/api/v1/ledger/export.csv`} data-testid="export-csv-link">Export Ledger CSV</a>
      </header>
      <main className="wrap">
        {error && <div className="err" data-testid="ui-error">{error}</div>}
        <section className="grid">
          {workspaces.map((ws) => {
            const pct = Math.min(100, Math.round((ws.spent_cents / Math.max(1, ws.cap_cents)) * 100));
            return (
              <article key={ws.id} className="card" data-testid={`ws-card-${ws.id}`}>
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <strong>{ws.id}</strong>
                  <span>{ws.frozen ? "FROZEN" : "ACTIVE"}</span>
                </div>
                <p style={{ color: "var(--muted)", margin: "4px 0 8px" }}>{ws.name}</p>
                <div className="bar-bg"><div className="bar-fg" style={{ width: `${pct}%` }} /></div>
                <p data-testid={`ws-spent-${ws.id}`}>Spent: {ws.spent_cents} / {ws.cap_cents} cents</p>
                <button className="btn-sec" onClick={() => toggleFrozen(ws)}>{ws.frozen ? "Unfreeze" : "Freeze"}</button>
              </article>
            );
          })}
        </section>

        <section className="grid">
          <form className="card" onSubmit={handleCreate}>
            <h3>Create Workspace Policy</h3>
            <div className="row">
              <input data-testid="create-id" placeholder="WS-TEAM-303" value={newId} onChange={(e) => setNewId(e.target.value)} />
              <input data-testid="create-name" placeholder="Policy Name" value={newName} onChange={(e) => setNewName(e.target.value)} />
              <input data-testid="create-cap" type="number" value={newCap} onChange={(e) => setNewCap(e.target.value)} />
              <button className="btn" type="submit" data-testid="create-submit">Create Policy</button>
            </div>
          </form>

          <form className="card" onSubmit={handleCharge}>
            <h3>Execute Quota Debit</h3>
            <div className="row">
              <select data-testid="charge-ws" value={chargeWs} onChange={(e) => setChargeWs(e.target.value)}>
                {workspaces.map((w) => <option key={w.id} value={w.id}>{w.id}</option>)}
              </select>
              <input data-testid="charge-amt" type="number" value={chargeAmt} onChange={(e) => setChargeAmt(e.target.value)} />
              <input data-testid="charge-label" value={chargeLabel} onChange={(e) => setChargeLabel(e.target.value)} />
              <input data-testid="charge-idem" placeholder="Idempotency-Key (opt)" value={idemKey} onChange={(e) => setIdemKey(e.target.value)} />
              <button className="btn" type="submit" data-testid="charge-submit">Debit</button>
            </div>
          </form>
        </section>
      </main>
    </div>
  );
}

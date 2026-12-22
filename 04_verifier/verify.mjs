import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn, execSync, execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const TARGET = path.resolve(process.argv[2] || "../03_reference_solution");
const PYTHON_BIN = process.env.PYTHON_BIN || "python3";
const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

async function waitUp(url) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timeout waiting for ${url}`);
}

async function stopProc(p) {
  if (!p || p.killed) return;
  p.kill("SIGTERM");
  await Promise.race([
    new Promise((res) => p.once("exit", res)),
    new Promise((res) => setTimeout(res, 2500)),
  ]);
  if (!p.killed) p.kill("SIGKILL");
}

function startBackend(apiPort, dbPath) {
  return spawn(
    PYTHON_BIN,
    ["-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", String(apiPort)],
    {
      cwd: path.join(TARGET, "backend"),
      env: { ...process.env, QUOTA_DB_PATH: dbPath },
      stdio: "pipe",
    }
  );
}

const results = [];
function record(id, ok, detail = "") {
  results.push({ id, ok: Boolean(ok), detail });
}

const apiPort = await freePort();
const webPort = await freePort();
const dbPath = path.join("/tmp", `qg_${Date.now()}_${process.pid}.db`);
const apiBase = `http://127.0.0.1:${apiPort}`;
const webBase = `http://127.0.0.1:${webPort}`;

let apiProc = startBackend(apiPort, dbPath);
let webProc = null;

try {
  await waitUp(`${apiBase}/healthz`);

  // V-01: healthz, readyz, seeded workspaces, 404 handling
  let v01 = false;
  try {
    const h = await fetch(`${apiBase}/healthz`);
    const rdy = await fetch(`${apiBase}/readyz`);
    const ws = await fetch(`${apiBase}/api/v1/workspaces`).then((r) => r.json());
    const nf = await fetch(`${apiBase}/api/v1/workspaces/WS-NOPE`);
    v01 = h.status === 200 && rdy.status === 200 && Array.isArray(ws.workspaces) && ws.workspaces.length >= 2 && nf.status === 404;
  } catch {}
  record("V-01", v01, "healthz/readyz & seeded workspaces");

  // V-02: validation & simple overdraft guard
  let v02 = false;
  try {
    const badAmt = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101/charge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount_cents: 0, key_label: "zero" }),
    });
    const over = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101/charge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount_cents: 999999, key_label: "huge" }),
    });
    const after = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101`).then((r) => r.json());
    v02 = (badAmt.status === 422 || badAmt.status === 400) && over.status === 409 && after.spent_cents === 0;
  } catch {}
  record("V-02", v02, "amount validation & overdraft guard");

  // V-03: concurrent race guard (12 x 1500 against 5000 cap -> max 3 succeed = 4500)
  let v03 = false;
  try {
    await fetch(`${apiBase}/api/v1/workspaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "WS-RACE-5K", name: "Race Guard Pool", cap_cents: 5000 }),
    });
    const resps = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        fetch(`${apiBase}/api/v1/workspaces/WS-RACE-5K/charge`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ amount_cents: 1500, key_label: `r-${i}` }),
        })
      )
    );
    const okCnt = resps.filter((r) => r.status >= 200 && r.status < 300).length;
    const conflictCnt = resps.filter((r) => r.status === 409).length;
    const wsState = await fetch(`${apiBase}/api/v1/workspaces/WS-RACE-5K`).then((r) => r.json());
    v03 = okCnt === 3 && conflictCnt === 9 && wsState.spent_cents === 4500 && wsState.remaining_cents === 500;
  } catch {}
  record("V-03", v03, "atomic concurrent debit");

  // V-04: idempotency key replay & mismatch conflict
  let v04 = false;
  try {
    const r1 = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101/charge`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "idem-key-1" },
      body: JSON.stringify({ amount_cents: 2500, key_label: "gpu-job" }),
    });
    const b1 = await r1.json();
    const r2 = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101/charge`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "idem-key-1" },
      body: JSON.stringify({ amount_cents: 2500, key_label: "gpu-job" }),
    });
    const b2 = await r2.json();
    const mismatch = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101/charge`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "idem-key-1" },
      body: JSON.stringify({ amount_cents: 3000, key_label: "gpu-job" }),
    });
    const wsCore = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101`).then((r) => r.json());
    v04 =
      r1.status < 300 &&
      r2.status < 300 &&
      b1.transaction_id === b2.transaction_id &&
      wsCore.spent_cents === 2500 &&
      mismatch.status === 409;
  } catch {}
  record("V-04", v04, "idempotency key dedup & conflict");

  // V-05: process restart persistence
  let v05 = false;
  try {
    await fetch(`${apiBase}/api/v1/workspaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "WS-PERSIST-5", name: "Restart Persistence", cap_cents: 8000 }),
    });
    await fetch(`${apiBase}/api/v1/workspaces/WS-PERSIST-5/charge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount_cents: 1700, key_label: "pre-sigterm" }),
    });
    const preCore = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101`).then((r) => r.json());
    const preRace = await fetch(`${apiBase}/api/v1/workspaces/WS-RACE-5K`).then((r) => r.json());
    await stopProc(apiProc);
    apiProc = startBackend(apiPort, dbPath);
    await waitUp(`${apiBase}/healthz`);
    const wsCore = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101`).then((r) => r.json());
    const wsRace = await fetch(`${apiBase}/api/v1/workspaces/WS-RACE-5K`).then((r) => r.json());
    const wsPers = await fetch(`${apiBase}/api/v1/workspaces/WS-PERSIST-5`).then((r) => r.json());
    v05 = wsCore.spent_cents === preCore.spent_cents && wsRace.spent_cents === preRace.spent_cents && wsPers.spent_cents === 1700;
  } catch {}
  record("V-05", v05, "SQLite WAL persistence across SIGTERM restart");

  // V-06: patch invariant + CSV UTF-8 BOM strict 6-column full-row & multiplicity reconciliation
  let v06 = false;
  try {
    const parseCsvLine = (line) => {
      const cols = [];
      let cur = "";
      let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQ) {
          if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
          else if (ch === '"') inQ = false;
          else cur += ch;
        } else {
          if (ch === '"') inQ = true;
          else if (ch === ",") { cols.push(cur); cur = ""; }
          else cur += ch;
        }
      }
      cols.push(cur);
      return cols;
    };
    const badPatch = await fetch(`${apiBase}/api/v1/workspaces/WS-CORE-101`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cap_cents: 1000 }),
    });
    const wsAll = await fetch(`${apiBase}/api/v1/workspaces`).then((r) => r.json());
    const expectedRows = [];
    for (const w of (wsAll.workspaces || [])) {
      const lg = await fetch(`${apiBase}/api/v1/workspaces/${encodeURIComponent(w.id)}/ledger`).then((r) => r.json());
      for (const e of (lg.entries || [])) expectedRows.push(e);
    }
    const expectedSorted = expectedRows
      .map((e) => JSON.stringify([e.workspace_id, e.key_label, String(e.amount_cents), String(e.cap_cents), e.status, e.created_at]))
      .sort();
    const csvResp = await fetch(`${apiBase}/api/v1/ledger/export.csv`);
    const buf = Buffer.from(await csvResp.arrayBuffer());
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    const text = buf.slice(3).toString("utf-8").trim();
    const lines = text.split(/\r?\n/);
    const hdrOk = lines[0] === "workspace_id,key_label,amount_cents,cap_cents,status,created_at";
    const actualSorted = lines.slice(1).map((ln) => JSON.stringify(parseCsvLine(ln))).sort();
    const csvExactMatch =
      actualSorted.length === expectedSorted.length &&
      actualSorted.every((val, i) => val === expectedSorted[i]);
    v06 = badPatch.status === 409 && csvResp.status === 200 && hasBom && hdrOk && csvExactMatch && expectedRows.length >= 4;
  } catch {}
  record("V-06", v06, "cap invariant + exact 6-col CSV multiset match");

  // V-07: frontend TypeScript & Vite production build
  let v07 = false;
  try {
    execSync("npx tsc --noEmit && npm run build", { cwd: path.join(TARGET, "frontend"), stdio: "pipe" });
    v07 = fs.existsSync(path.join(TARGET, "frontend/dist/index.html"));
  } catch {}
  record("V-07", v07, "React tsc & vite build");

  // V-08: Playwright React live UI E2E + reload persistence
  let v08 = false;
  try {
    if (v07) {
      webProc = spawn("npx", ["vite", "preview", "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"], {
        cwd: path.join(TARGET, "frontend"),
        stdio: "pipe",
      });
      await waitUp(webBase);
      const browser = await chromium.launch({
        executablePath: fs.existsSync(MAC_CHROME) ? MAC_CHROME : undefined,
        headless: true,
      });
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await ctx.addInitScript((url) => { window.__API_BASE__ = url; }, apiBase);
      const page = await ctx.newPage();
      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });

      await page.goto(webBase, { waitUntil: "networkidle" });
      await page.getByTestId("create-id").fill("WS-UI-909");
      await page.getByTestId("create-name").fill("UI Test Tenant");
      await page.getByTestId("create-cap").fill("9000");
      await page.getByTestId("create-submit").click();
      await page.getByTestId("ws-card-WS-UI-909").waitFor({ timeout: 5000 });

      await page.getByTestId("charge-ws").selectOption("WS-UI-909");
      await page.getByTestId("charge-amt").fill("1200");
      await page.getByTestId("charge-submit").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="ws-spent-WS-UI-909"]')?.textContent?.includes("1200"));

      await page.reload({ waitUntil: "networkidle" });
      const textAfterReload = await page.getByTestId("ws-spent-WS-UI-909").innerText();
      v08 = textAfterReload.includes("1200 / 9000") && errs.length === 0;
      await browser.close();
    }
  } catch {}
  record("V-08", v08, "Playwright React+FastAPI live UI E2E");
} finally {
  await stopProc(webProc);
  await stopProc(apiProc);
  for (const suffix of ["", "-wal", "-shm"]) {
    try { fs.unlinkSync(dbPath + suffix); } catch {}
  }
}

const passed = results.filter((r) => r.ok).length;
const out = { total: results.length, passed, results };
console.log(JSON.stringify(out, null, 2));
process.exit(passed === results.length ? 0 : 1);

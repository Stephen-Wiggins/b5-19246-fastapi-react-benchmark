import csv
import hashlib
import io
import json
import os
import sqlite3
import time
import uuid
from contextlib import asynccontextmanager
from typing import Optional
from fastapi import FastAPI, Header, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

DB_PATH = os.environ.get("QUOTA_DB_PATH", "/tmp/quotaguard_ref.db")


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=10.0, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db():
    conn = get_conn()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """CREATE TABLE IF NOT EXISTS workspaces (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                cap_cents INTEGER NOT NULL CHECK(cap_cents > 0),
                spent_cents INTEGER NOT NULL DEFAULT 0 CHECK(spent_cents >= 0),
                frozen INTEGER NOT NULL DEFAULT 0,
                version INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS ledger_entries (
                transaction_id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL,
                key_label TEXT NOT NULL,
                amount_cents INTEGER NOT NULL,
                cap_cents INTEGER NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                FOREIGN KEY(workspace_id) REFERENCES workspaces(id)
            )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS idempotency_records (
                workspace_id TEXT NOT NULL,
                idem_key TEXT NOT NULL,
                req_hash TEXT NOT NULL,
                response_json TEXT NOT NULL,
                PRIMARY KEY(workspace_id, idem_key)
            )"""
        )
        cnt = conn.execute("SELECT COUNT(*) FROM workspaces").fetchone()[0]
        if cnt == 0:
            conn.execute(
                "INSERT INTO workspaces (id, name, cap_cents, spent_cents, frozen, version) VALUES (?, ?, ?, ?, ?, 1)",
                ("WS-CORE-101", "Core Inference Gateway", 50000, 0, 0),
            )
            conn.execute(
                "INSERT INTO workspaces (id, name, cap_cents, spent_cents, frozen, version) VALUES (?, ?, ?, ?, ?, 1)",
                ("WS-ML-202", "Embedding Pipeline", 100000, 12000, 0),
            )
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(title="QuotaGuard Reference API", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


class CreateWorkspaceReq(BaseModel):
    id: str = Field(..., min_length=2, max_length=64)
    name: str = Field(..., min_length=1, max_length=120)
    cap_cents: int = Field(..., gt=0)


class PatchWorkspaceReq(BaseModel):
    cap_cents: Optional[int] = Field(default=None, gt=0)
    frozen: Optional[bool] = None


class ChargeReq(BaseModel):
    amount_cents: int = Field(..., gt=0)
    key_label: str = Field(default="default", min_length=1, max_length=80)


def ws_to_dict(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "cap_cents": row["cap_cents"],
        "spent_cents": row["spent_cents"],
        "remaining_cents": max(0, row["cap_cents"] - row["spent_cents"]),
        "frozen": bool(row["frozen"]),
        "version": row["version"],
        "created_at": row["created_at"],
    }


def csv_safe(val: object) -> str:
    s = str(val)
    if s and s[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + s
    return s


@app.get("/healthz")
def healthz():
    return {"status": "ok"}


@app.get("/readyz")
def readyz(response: Response):
    conn = get_conn()
    try:
        cnt = conn.execute("SELECT COUNT(*) FROM workspaces").fetchone()[0]
        return {"status": "ready", "workspaces": cnt}
    except Exception as exc:
        response.status_code = 503
        return {"status": "unavailable", "detail": str(exc)}
    finally:
        conn.close()


@app.get("/api/v1/workspaces")
def list_workspaces():
    conn = get_conn()
    try:
        rows = conn.execute("SELECT * FROM workspaces ORDER BY id").fetchall()
        return {"workspaces": [ws_to_dict(r) for r in rows]}
    finally:
        conn.close()


@app.get("/api/v1/workspaces/{ws_id}")
def get_workspace(ws_id: str):
    conn = get_conn()
    try:
        row = conn.execute("SELECT * FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="workspace not found")
        return ws_to_dict(row)
    finally:
        conn.close()


@app.post("/api/v1/workspaces", status_code=201)
def create_workspace(req: CreateWorkspaceReq):
    ws_id = req.id.strip()
    conn = get_conn()
    try:
        conn.execute("BEGIN IMMEDIATE")
        exists = conn.execute("SELECT 1 FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
        if exists:
            conn.execute("ROLLBACK")
            raise HTTPException(status_code=409, detail="workspace already exists")
        conn.execute(
            "INSERT INTO workspaces (id, name, cap_cents, spent_cents, frozen, version) VALUES (?, ?, ?, 0, 0, 1)",
            (ws_id, req.name.strip(), req.cap_cents),
        )
        row = conn.execute("SELECT * FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
        conn.execute("COMMIT")
        return ws_to_dict(row)
    except HTTPException:
        raise
    except Exception:
        conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


@app.patch("/api/v1/workspaces/{ws_id}")
def patch_workspace(ws_id: str, req: PatchWorkspaceReq):
    conn = get_conn()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
        if not row:
            conn.execute("ROLLBACK")
            raise HTTPException(status_code=404, detail="workspace not found")
        next_cap = req.cap_cents if req.cap_cents is not None else row["cap_cents"]
        next_frozen = (1 if req.frozen else 0) if req.frozen is not None else row["frozen"]
        if next_cap < row["spent_cents"]:
            conn.execute("ROLLBACK")
            raise HTTPException(status_code=409, detail="cap_cents cannot be below spent_cents")
        conn.execute(
            "UPDATE workspaces SET cap_cents = ?, frozen = ?, version = version + 1 WHERE id = ?",
            (next_cap, next_frozen, ws_id),
        )
        updated = conn.execute("SELECT * FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
        conn.execute("COMMIT")
        return ws_to_dict(updated)
    except HTTPException:
        raise
    except Exception:
        conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


@app.post("/api/v1/workspaces/{ws_id}/charge")
def charge_workspace(
    ws_id: str,
    req: ChargeReq,
    idempotency_key: Optional[str] = Header(default=None, alias="Idempotency-Key"),
):
    key_label = req.key_label.strip()
    idem = idempotency_key.strip() if idempotency_key and idempotency_key.strip() else None
    req_hash = hashlib.sha256(f"{ws_id}:{req.amount_cents}:{key_label}".encode()).hexdigest()

    for attempt in range(8):
        conn = get_conn()
        try:
            conn.execute("BEGIN IMMEDIATE")
            if idem is not None:
                prev = conn.execute(
                    "SELECT req_hash, response_json FROM idempotency_records WHERE workspace_id = ? AND idem_key = ?",
                    (ws_id, idem),
                ).fetchone()
                if prev is not None:
                    if prev["req_hash"] != req_hash:
                        conn.execute("ROLLBACK")
                        raise HTTPException(status_code=409, detail="Idempotency-Key payload mismatch")
                    payload = json.loads(prev["response_json"])
                    conn.execute("COMMIT")
                    return payload

            row = conn.execute("SELECT * FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
            if not row:
                conn.execute("ROLLBACK")
                raise HTTPException(status_code=404, detail="workspace not found")
            if row["frozen"]:
                conn.execute("ROLLBACK")
                raise HTTPException(status_code=409, detail="workspace quota is frozen")

            cur = conn.execute(
                "UPDATE workspaces SET spent_cents = spent_cents + ?, version = version + 1 "
                "WHERE id = ? AND frozen = 0 AND spent_cents + ? <= cap_cents",
                (req.amount_cents, ws_id, req.amount_cents),
            )
            if cur.rowcount == 0:
                conn.execute("ROLLBACK")
                raise HTTPException(status_code=409, detail="quota cap exceeded")

            updated = conn.execute("SELECT * FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
            tx_id = f"TX-{uuid.uuid4().hex[:12].upper()}"
            conn.execute(
                "INSERT INTO ledger_entries (transaction_id, workspace_id, key_label, amount_cents, cap_cents, status) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (tx_id, ws_id, key_label, req.amount_cents, updated["cap_cents"], "CHARGED"),
            )
            payload = {
                "transaction_id": tx_id,
                "workspace_id": ws_id,
                "key_label": key_label,
                "amount_cents": req.amount_cents,
                "spent_cents": updated["spent_cents"],
                "cap_cents": updated["cap_cents"],
                "remaining_cents": max(0, updated["cap_cents"] - updated["spent_cents"]),
                "idempotency_key": idem,
            }
            if idem is not None:
                conn.execute(
                    "INSERT INTO idempotency_records (workspace_id, idem_key, req_hash, response_json) VALUES (?, ?, ?, ?)",
                    (ws_id, idem, req_hash, json.dumps(payload)),
                )
            conn.execute("COMMIT")
            return payload
        except sqlite3.OperationalError as exc:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
            if "locked" in str(exc).lower() and attempt < 7:
                time.sleep(0.02 * (attempt + 1))
                continue
            raise
        except HTTPException:
            raise
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
            raise
        finally:
            conn.close()


@app.get("/api/v1/workspaces/{ws_id}/ledger")
def get_ledger(ws_id: str):
    conn = get_conn()
    try:
        ws = conn.execute("SELECT 1 FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
        if not ws:
            raise HTTPException(status_code=404, detail="workspace not found")
        rows = conn.execute(
            "SELECT transaction_id, workspace_id, key_label, amount_cents, cap_cents, status, created_at "
            "FROM ledger_entries WHERE workspace_id = ? ORDER BY rowid DESC",
            (ws_id,),
        ).fetchall()
        return {"entries": [dict(r) for r in rows]}
    finally:
        conn.close()


@app.get("/api/v1/ledger/export.csv")
def export_ledger_csv():
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT workspace_id, key_label, amount_cents, cap_cents, status, created_at "
            "FROM ledger_entries ORDER BY rowid ASC"
        ).fetchall()
        buf = io.StringIO()
        writer = csv.writer(buf, lineterminator="\r\n", quoting=csv.QUOTE_MINIMAL)
        writer.writerow(["workspace_id", "key_label", "amount_cents", "cap_cents", "status", "created_at"])
        for r in rows:
            writer.writerow([
                csv_safe(r["workspace_id"]),
                csv_safe(r["key_label"]),
                r["amount_cents"],
                r["cap_cents"],
                csv_safe(r["status"]),
                csv_safe(r["created_at"]),
            ])
        csv_bytes = ("\ufeff" + buf.getvalue()).encode("utf-8")
        return Response(
            content=csv_bytes,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="quotaguard-ledger.csv"'},
        )
    finally:
        conn.close()

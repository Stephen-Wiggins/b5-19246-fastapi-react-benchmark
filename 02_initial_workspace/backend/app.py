import os
import sqlite3
import time
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

DB_PATH = os.environ.get("QUOTA_DB_PATH", "/tmp/quotaguard_init.db")
app = FastAPI(title="QuotaGuard Starter")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


def get_conn():
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    conn = get_conn()
    conn.execute(
        """CREATE TABLE IF NOT EXISTS workspaces (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            cap_cents INTEGER NOT NULL,
            spent_cents INTEGER NOT NULL DEFAULT 0,
            frozen INTEGER NOT NULL DEFAULT 0
        )"""
    )
    if conn.execute("SELECT COUNT(*) FROM workspaces").fetchone()[0] == 0:
        conn.execute(
            "INSERT INTO workspaces (id, name, cap_cents, spent_cents, frozen) VALUES (?, ?, ?, ?, ?)",
            ("WS-CORE-101", "Core Inference Gateway", 50000, 0, 0),
        )
        conn.execute(
            "INSERT INTO workspaces (id, name, cap_cents, spent_cents, frozen) VALUES (?, ?, ?, ?, ?)",
            ("WS-ML-202", "Embedding Pipeline", 100000, 12000, 0),
        )
    conn.commit()
    conn.close()


init_db()


class CreateWorkspaceReq(BaseModel):
    id: str
    name: str
    cap_cents: int


class ChargeReq(BaseModel):
    amount_cents: int
    key_label: str = "default"


@app.get("/healthz")
def healthz():
    return {"status": "ok"}


@app.get("/api/v1/workspaces")
def list_workspaces():
    conn = get_conn()
    rows = [dict(r) for r in conn.execute("SELECT * FROM workspaces ORDER BY id").fetchall()]
    conn.close()
    return {"workspaces": rows}


@app.post("/api/v1/workspaces")
def create_workspace(req: CreateWorkspaceReq):
    conn = get_conn()
    conn.execute(
        "INSERT INTO workspaces (id, name, cap_cents, spent_cents, frozen) VALUES (?, ?, ?, 0, 0)",
        (req.id, req.name, req.cap_cents),
    )
    conn.commit()
    conn.close()
    return {"id": req.id, "cap_cents": req.cap_cents, "spent_cents": 0}


@app.post("/api/v1/workspaces/{ws_id}/charge")
def charge_workspace(ws_id: str, req: ChargeReq):
    # Deliberately naive read-then-write without BEGIN IMMEDIATE or Idempotency-Key
    conn = get_conn()
    row = conn.execute("SELECT * FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
    if not row:
        conn.close()
        raise HTTPException(status_code=404, detail="workspace not found")
    time.sleep(0.015)
    new_spent = row["spent_cents"] + req.amount_cents
    conn.execute("UPDATE workspaces SET spent_cents = ? WHERE id = ?", (new_spent, ws_id))
    conn.commit()
    conn.close()
    return {"workspace_id": ws_id, "amount_cents": req.amount_cents, "spent_cents": new_spent}

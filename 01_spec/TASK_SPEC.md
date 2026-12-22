# B5-19246: QuotaGuard — Multi-Tenant API Quota & Spend Policy Feature

## Context
You are extending **QuotaGuard**, an internal developer API usage metering & budget ledger built with **FastAPI + SQLite3 (`backend/app.py`)** and **React 19 + TypeScript (`frontend/`)**.

## Starter State (`02_initial_workspace/`)
The starter repo boots `/healthz`, lists pre-seeded workspaces (`WS-CORE-101`, `WS-ML-202`), creates workspaces, and exposes a basic non-atomic charge endpoint, with a placeholder React page.

## Feature Requirements
1. **Readiness Probe (`GET /readyz`)**: Verify live SQLite query execution and return `200 {"status": "ready", ...}` (or `503` if unreadable).
2. **Atomic Quota Debit (`POST /api/v1/workspaces/{id}/charge`)**:
   - Accept `{ "amount_cents": int (>0), "key_label": str }`. Reject non-positive integers with `422`.
   - Enforce `spent_cents + amount_cents <= cap_cents` and `frozen == 0` atomically in SQLite (no lost updates or overdrafts under high concurrency -> overflow attempts must return `409 Conflict`).
   - Support optional `Idempotency-Key` request header scoped per workspace: replaying the same key with identical payload must NOT double-charge and must return the original transaction receipt; reusing the same key with a different payload must return `409 Conflict`.
3. **Policy Creation & Cap Invariant (`POST /api/v1/workspaces`, `PATCH /api/v1/workspaces/{id}`)**:
   - Creating a workspace validates positive `cap_cents` and persists to SQLite.
   - Updating `cap_cents` below already-accrued `spent_cents` must fail with `409 Conflict`.
4. **Ledger Query & BOM CSV Export (`GET /api/v1/workspaces/{id}/ledger`, `GET /api/v1/ledger/export.csv`)**:
   - `export.csv` must emit UTF-8 BOM (`\xef\xbb\xbf`), RFC-4180 quoting with formula-injection neutralization, and exact header `workspace_id,key_label,amount_cents,cap_cents,status,created_at`.
5. **SQLite WAL Persistence**: All policies, debits, and idempotency keys must survive `SIGTERM` process restarts cleanly.
6. **React 19 Dashboard (`frontend/`)**:
   - Display real workspace quota bars, create-policy form, charge-execution form (with optional `Idempotency-Key`), frozen toggle / cap editor, CSV export trigger, and clear inline validation/conflict feedback that persists after full browser reload.

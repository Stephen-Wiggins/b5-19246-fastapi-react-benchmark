# QuotaGuard — Multi-Tenant API Quota & Spend Policy Feature (`B5-19246`)

Full-stack FastAPI + React + SQLite3 WAL feature development benchmark implementing atomic quota debit concurrency guards, idempotent charge replay, policy cap invariants, BOM CSV export, readiness checks, and interactive policy dashboard.

## Repository Layout
- `01_spec/TASK_SPEC.md`: Problem statement, backward-compatibility contract, and acceptance requirements.
- `02_initial_workspace/`: Starter FastAPI + React codebase (compiles & runs `/healthz`, missing or incomplete target features/guards).
- `03_reference_solution/`: Complete FastAPI + React reference solution passing all 8 automated checks.
- `04_verifier/`: Independent black-box verifier (`verify.mjs` + `self_test.sh`) covering backend API concurrency/persistence, schema/CSV invariants, React TypeScript build, and Playwright live UI E2E checks.

## Local Verification
```bash
python3 -m venv .venv && .venv/bin/pip install -r 03_reference_solution/backend/requirements.txt
(cd 03_reference_solution/frontend && npm ci && npm run build)
(cd 04_verifier && npm ci)

# 1. Starter workspace must fail
! PYTHON_BIN="$(pwd)/.venv/bin/python" node 04_verifier/verify.mjs ./02_initial_workspace

# 2. Reference solution must pass 8/8
PYTHON_BIN="$(pwd)/.venv/bin/python" node 04_verifier/verify.mjs ./03_reference_solution

# 3. Anti-cheat mutant isolation & alt-valid check
PYTHON_BIN="$(pwd)/.venv/bin/python" ./04_verifier/self_test.sh
```

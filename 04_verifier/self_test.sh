#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
REF="$ROOT/03_reference_solution"
INIT="$ROOT/02_initial_workspace"
PY_BIN="${PYTHON_BIN:-python3}"

TMP_BASE="$(mktemp -d)"
trap 'rm -rf "$TMP_BASE"' EXIT

echo "[1/5] Confirm 02_initial_workspace fails verifier..."
set +e
PYTHON_BIN="$PY_BIN" node "$HERE/verify.mjs" "$INIT" > "$TMP_BASE/init.json" 2>&1
rc_init=$?
set -e
if [ "$rc_init" -eq 0 ]; then
  echo "FAIL: 02_initial_workspace unexpectedly passed"
  exit 1
fi
echo "OK: 02_initial_workspace failed cleanly (rc=$rc_init)"

echo "[2/5] Confirm 03_reference_solution passes 8/8..."
PYTHON_BIN="$PY_BIN" node "$HERE/verify.mjs" "$REF" > "$TMP_BASE/ref.json"
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (d.total !== 8 || d.passed !== 8) { console.error("Ref failed", d); process.exit(1); }
console.log(`REF SUMMARY: passed=${d.passed}/${d.total}`);
' "$TMP_BASE/ref.json"

clone_ref() {
  local dst="$1"
  mkdir -p "$dst/backend" "$dst/frontend"
  cp -R "$REF/backend/"* "$dst/backend/"
  cp "$REF/frontend/package.json" "$REF/frontend/package-lock.json" "$REF/frontend/tsconfig.json" "$REF/frontend/vite.config.ts" "$REF/frontend/index.html" "$dst/frontend/"
  cp -R "$REF/frontend/src" "$dst/frontend/"
  if [ -d "$REF/frontend/dist" ]; then cp -R "$REF/frontend/dist" "$dst/frontend/"; fi
  ln -s "$REF/frontend/node_modules" "$dst/frontend/node_modules"
}

run_mutant() {
  local name="$1"
  local expected_fail="$2"
  local mdir="$TMP_BASE/$name"
  clone_ref "$mdir"
  "$PY_BIN" - "$mdir/backend/app.py" "$name" <<'PYEOF'
import sys
fp, kind = sys.argv[1], sys.argv[2]
txt = open(fp).read()
if kind == "mut_race":
    old = '''            cur = conn.execute(
                "UPDATE workspaces SET spent_cents = spent_cents + ?, version = version + 1 "
                "WHERE id = ? AND frozen = 0 AND spent_cents + ? <= cap_cents",
                (req.amount_cents, ws_id, req.amount_cents),
            )
            if cur.rowcount == 0:
                conn.execute("ROLLBACK")
                raise HTTPException(status_code=409, detail="quota cap exceeded")'''
    new = '''            if row["spent_cents"] + req.amount_cents > row["cap_cents"]:
                conn.execute("ROLLBACK")
                raise HTTPException(status_code=409, detail="quota cap exceeded")
            conn.execute("COMMIT")
            time.sleep(0.03)
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("UPDATE workspaces SET spent_cents = ?, version = version + 1 WHERE id = ?", (row["spent_cents"] + req.amount_cents, ws_id))'''
    assert old in txt
    txt = txt.replace(old, new)
elif kind == "mut_idem":
    old = "idem = idempotency_key.strip() if idempotency_key and idempotency_key.strip() else None"
    assert old in txt
    txt = txt.replace(old, "idem = None")
elif kind == "mut_csv_bom":
    lines = txt.splitlines(keepends=True)
    replaced = False
    for idx, ln in enumerate(lines):
        if "buf.getvalue()).encode" in ln:
            lines[idx] = '        csv_bytes = buf.getvalue().encode("utf-8")' + chr(10)
            replaced = True
            break
    assert replaced
    txt = "".join(lines)
elif kind == "mut_csv_race_amt":
    old = '                r["amount_cents"],'
    assert old in txt
    txt = txt.replace(old, '                (0 if r["workspace_id"] == "WS-RACE-5K" else r["amount_cents"]),', 1)
open(fp, "w").write(txt)
PYEOF
  if cmp -s "$REF/backend/app.py" "$mdir/backend/app.py"; then
    echo "FAIL: mutant $name made no code change"
    exit 1
  fi
  set +e
  PYTHON_BIN="$PY_BIN" node "$HERE/verify.mjs" "$mdir" > "$TMP_BASE/$name.json"
  local rc=$?
  set -e
  if [ "$rc" -ne 1 ]; then
    echo "FAIL: mutant $name exited $rc (expected 1)"
    cat "$TMP_BASE/$name.json"
    exit 1
  fi
  node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const exp = process.argv[2];
const uniqueIds = new Set(d.results.map(r => r.id));
if (d.total !== 8 || d.results.length !== 8 || uniqueIds.size !== 8 || d.passed !== 7) {
  console.error("Bad summary shape:", d); process.exit(1);
}
const failed = d.results.filter(r => !r.ok).map(r => r.id);
if (failed.length !== 1 || failed[0] !== exp) {
  console.error(`Expected ONLY ${exp} to fail, got:`, failed); process.exit(1);
}
console.log(`MUTANT ISOLATION OK (${exp}): total=8 results=8 unique=8 passed=7 failed=[${failed[0]}]`);
' "$TMP_BASE/$name.json" "$expected_fail"
}

echo "[3/5] Verifying 4 isolated single-check mutants (incl. same-row-count RACE amount spoof)..."
run_mutant "mut_race" "V-03"
run_mutant "mut_idem" "V-04"
run_mutant "mut_csv_bom" "V-06"
run_mutant "mut_csv_race_amt" "V-06"

echo "[4/5] Verifying distinct valid implementation (optimistic CAS + 201 status)..."
ALT="$TMP_BASE/alt_valid"
clone_ref "$ALT"
"$PY_BIN" - "$ALT/backend/app.py" <<'PYEOF'
import sys
fp = sys.argv[1]
txt = open(fp).read()
# Replace pessimistic BEGIN IMMEDIATE charge with optimistic version-CAS update loop + HTTP 201 on new charge
old_block = '''            cur = conn.execute(
                "UPDATE workspaces SET spent_cents = spent_cents + ?, version = version + 1 "
                "WHERE id = ? AND frozen = 0 AND spent_cents + ? <= cap_cents",
                (req.amount_cents, ws_id, req.amount_cents),
            )
            if cur.rowcount == 0:
                conn.execute("ROLLBACK")
                raise HTTPException(status_code=409, detail="quota cap exceeded")'''
new_block = '''            cur = conn.execute(
                "UPDATE workspaces SET spent_cents = spent_cents + ?, version = version + 1 "
                "WHERE id = ? AND version = ? AND frozen = 0 AND spent_cents + ? <= cap_cents",
                (req.amount_cents, ws_id, row["version"], req.amount_cents),
            )
            if cur.rowcount == 0:
                conn.execute("ROLLBACK")
                latest = conn.execute("SELECT version, spent_cents, cap_cents, frozen FROM workspaces WHERE id = ?", (ws_id,)).fetchone()
                if latest and latest["version"] != row["version"] and not latest["frozen"] and latest["spent_cents"] + req.amount_cents <= latest["cap_cents"]:
                    continue
                raise HTTPException(status_code=409, detail="quota cap exceeded")'''
assert old_block in txt
txt = txt.replace(old_block, new_block)
txt = txt.replace('@app.post("/api/v1/workspaces/{ws_id}/charge")', '@app.post("/api/v1/workspaces/{ws_id}/charge", status_code=201)')
open(fp, "w").write(txt)
PYEOF
if cmp -s "$REF/backend/app.py" "$ALT/backend/app.py"; then
  echo "FAIL: alt_valid identical to ref"
  exit 1
fi
PYTHON_BIN="$PY_BIN" node "$HERE/verify.mjs" "$ALT" > "$TMP_BASE/alt.json"
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (d.total !== 8 || d.passed !== 8) { console.error("alt_valid failed:", d); process.exit(1); }
console.log(`ALT_VALID SUMMARY: passed=${d.passed}/${d.total}`);
' "$TMP_BASE/alt.json"
echo "[5/5] ALL B5-19246 SELF-TEST CHECKS PASSED!"

#!/usr/bin/env bash
# Back up, then delete, named temporary_attendance rows of one employee.
#   delete-rows.sh <employeeId> <id,id,...>
# Refuses unless every id exists and belongs to that employee. Prints no secrets.
set -euo pipefail
EMP="$1"; IDS="$2"
[[ "$EMP" =~ ^[0-9]+$ && "$IDS" =~ ^[0-9]+(,[0-9]+)*$ ]] || { echo "bad args"; exit 1; }
N=$(tr ',' '\n' <<<"$IDS" | wc -l)
tmp=$(mktemp -d); chmod 700 "$tmp"; trap 'rm -rf "$tmp"' EXIT
gcloud run services describe salary-scan-standby --region asia-east1 --format=json > "$tmp/live.json"
node -e 'const s=require(process.argv[1]);process.stdout.write(s.spec.template.spec.containers[0].env.find(x=>x.name==="DATABASE_URL").value)' "$tmp/live.json" > "$tmp/dburl"
OUT=~/speedtest-results/cleanup-$(date -u +%Y%m%dT%H%M%SZ); mkdir -p "$OUT"; chmod 700 "$OUT"
psql "$(cat "$tmp/dburl")" -At -c "SELECT row_to_json(t) FROM temporary_attendance t WHERE employee_id=$EMP AND id IN ($IDS) ORDER BY id" > "$OUT/rows.jsonl"
FOUND=$(wc -l < "$OUT/rows.jsonl")
echo "backup: $OUT/rows.jsonl ($FOUND rows)"
[ "$FOUND" -eq "$N" ] || { echo "expected $N rows, found $FOUND; nothing deleted"; exit 1; }
psql "$(cat "$tmp/dburl")" -v ON_ERROR_STOP=1 -At <<SQL
BEGIN;
CREATE TEMP TABLE gone AS WITH d AS (DELETE FROM temporary_attendance WHERE employee_id=$EMP AND id IN ($IDS) RETURNING id) SELECT id FROM d;
DO \$\$ BEGIN IF (SELECT count(*) FROM gone) <> $N THEN RAISE EXCEPTION 'count mismatch'; END IF; END \$\$;
COMMIT;
SQL
LEFT=$(psql "$(cat "$tmp/dburl")" -At -c "SELECT count(*) FROM temporary_attendance WHERE id IN ($IDS)")
echo "deleted $N rows; left with those ids: $LEFT"

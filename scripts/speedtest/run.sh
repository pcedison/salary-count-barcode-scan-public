#!/usr/bin/env bash
# Clock-in speed test, run in Cloud Shell. Test data only; see README.md.
#   run.sh setup    build the new version, start two temporary services, add test employees
#   run.sh bench    time old vs new (about 17 minutes; --quick skips the long wait)
#   run.sh logs     server-side latency from Cloud Run request logs
#   run.sh cleanup  back up and delete test rows, delete both services and the test image
# MODE=port: compare the new version on the DB pooler's port 6543 vs 5432 (no old copy)
set -euo pipefail
cmd=${1:?usage: run.sh setup|bench|diag|reset|logs|cleanup|finish}
REGION=asia-east1
LIVE=salary-scan-standby
OLD=salary-scan-speedtest-old
NEW=salary-scan-speedtest
SESS=salary-scan-speedtest-s
MODE=${MODE:-}
WORK=$HOME/speedtest-work
KEEP=$HOME/speedtest-results
HERE=$(cd "$(dirname "$0")" && pwd)
REPO_URL=https://github.com/pcedison/salary-count-barcode-scan-public
umask 077
mkdir -p "$WORK" "$KEEP"
[ -n "$(gcloud config get-value project 2>/dev/null)" ] || { echo "no gcloud project set"; exit 1; }

new_image() {
  local live_image
  live_image=$(node -e 'const s=require(process.argv[1]);console.log(s.spec.template.spec.containers[0].image)' "$WORK/live.json")
  echo "${live_image%/*}/$NEW:speedtest"
}
url_of() { gcloud run services describe "$1" --region "$REGION" --format='value(status.url)'; }

case "$cmd" in
setup)
  [ -s "$WORK/test_session_secret" ] || openssl rand -hex 32 > "$WORK/test_session_secret"
  gcloud run services describe "$LIVE" --region "$REGION" --format=json > "$WORK/live.json"
  IMAGE=$(new_image)
  rm -rf "$WORK/src"
  git clone -q -b perf/clockin-speed --depth 1 "$REPO_URL" "$WORK/src"
  echo "building new version: $(git -C "$WORK/src" log --oneline -1)"
  gcloud builds submit "$WORK/src" --tag "$IMAGE" --quiet > "$WORK/build.log" 2>&1 || { tail -30 "$WORK/build.log"; exit 1; }
  echo "build ok"
  if [ "$MODE" = port ]; then
    node "$HERE/prepare.mjs" "$WORK/live.json" "$WORK" "$IMAGE" --port
    gcloud run services replace "$WORK/new.json" --region "$REGION" --quiet > /dev/null
    gcloud run services replace "$WORK/session.json" --region "$REGION" --quiet > /dev/null
    echo "port 6543: $(url_of $NEW)"
    echo "port 5432: $(url_of $SESS)"
    node "$HERE/seed.mjs" "$WORK" 0 20
  else
    node "$HERE/prepare.mjs" "$WORK/live.json" "$WORK" "$IMAGE"
    gcloud run services replace "$WORK/old.json" --region "$REGION" --quiet > /dev/null
    gcloud run services replace "$WORK/new.json" --region "$REGION" --quiet > /dev/null
    echo "old copy: $(url_of $OLD)"
    echo "new:      $(url_of $NEW)"
    node "$HERE/seed.mjs" "$WORK" 5 10
  fi
  psql "$(cat "$WORK/dburl")" -v ON_ERROR_STOP=1 -q -f "$WORK/seed.sql"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$WORK/started_at"
  echo "SETUP DONE"
  ;;
bench)
  # token and URLs first, then optional DELAY seconds (e.g. to let the old copy's rate limit reset)
  tok=$(gcloud auth print-identity-token)
  if [ "$MODE" = port ]; then old_url=$(url_of $NEW); new_url=$(url_of $SESS); flag=--port
  else old_url=$(url_of $OLD); new_url=$(url_of $NEW); flag=${2:-}; fi
  for u in "$old_url" "$new_url"; do
    code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $tok" "$u/live")
    [ "$code" = 200 ] || { echo "preflight: $u/live returned $code (sign-in token not accepted); stopping"; exit 1; }
  done
  echo "preflight ok"
  if [ -n "${DELAY:-}" ]; then echo "starting in $DELAY s"; sleep "$DELAY"; fi
  date -u
  ID_TOKEN=$tok node "$HERE/bench.mjs" "$old_url" "$new_url" "$WORK" $flag 2>&1 | tee "$WORK/bench.log"
  cp "$WORK/results.jsonl" "$WORK/summary.json" "$WORK/bench.log" "$KEEP/"
  echo "BENCH DONE"
  ;;
diag)
  pkill -f bench.mjs || true
  T=$(gcloud auth print-identity-token); U=$(url_of $OLD)
  for name in vendor-ui vendor-line; do
    F=$(curl -s -H "Authorization: Bearer $T" "$U/clock-in" | grep -o "/assets/$name[^\"]*" | head -1)
    echo "== $F"
    ID_TOKEN=$T timeout 100 node "$HERE/diag.mjs" "$U$F" 'br, gzip' 2 || true
    ID_TOKEN=$T timeout 100 node "$HERE/diag.mjs" "$U$F" identity 2 || true
    curl -s -o /dev/null -H 'Accept-Encoding: br, gzip' -H "Authorization: Bearer $T" -w 'curl %{http_code} %{time_total}s %{size_download}B http%{http_version} %{remote_ip}\n' "$U$F"
  done
  echo "DIAG DONE"
  ;;
redeploy)
  # rebuild from BRANCH and update only the port-5432 test service (port 6543 one stays as the baseline)
  : "${BRANCH:?set BRANCH}"
  IMAGE="$(new_image)-p"
  rm -rf "$WORK/src"
  git clone -q -b "$BRANCH" --depth 1 "$REPO_URL" "$WORK/src"
  echo "building: $(git -C "$WORK/src" log --oneline -1)"
  gcloud builds submit "$WORK/src" --tag "$IMAGE" --quiet > "$WORK/build.log" 2>&1 || { tail -30 "$WORK/build.log"; exit 1; }
  node -e 'const fs=require("fs");const p=process.argv[1];const s=JSON.parse(fs.readFileSync(p,"utf8"));if(s.metadata.name!=="salary-scan-speedtest-s")throw new Error("wrong service");s.spec.template.spec.containers[0].image=process.argv[2];fs.writeFileSync(p,JSON.stringify(s,null,2))' "$WORK/session.json" "$IMAGE"
  gcloud run services replace "$WORK/session.json" --region "$REGION" --quiet > /dev/null
  echo "port 5432 now runs $BRANCH: $(url_of $SESS)"
  echo "REDEPLOY DONE"
  ;;
reset)
  # back up, then delete the test employees' attendance rows from earlier runs (test rows only)
  cd "$WORK"
  ts=$(date -u +%H%M%S)
  psql "$(cat dburl)" -v ON_ERROR_STOP=1 -q -c "\\copy (SELECT * FROM temporary_attendance WHERE employee_id IN (SELECT id FROM employees WHERE id_number LIKE 'SPEEDTEST-%')) TO 'reset_attendance_$ts.csv' CSV HEADER"
  echo "backed up $(($(wc -l < reset_attendance_$ts.csv) - 1)) test rows"
  psql "$(cat dburl)" -v ON_ERROR_STOP=1 -c "DELETE FROM temporary_attendance WHERE employee_id IN (SELECT id FROM employees WHERE id_number LIKE 'SPEEDTEST-%')"
  mv reset_attendance_$ts.csv "$KEEP/"
  echo "RESET DONE"
  ;;
logs)
  since=$(cat "$WORK/started_at")
  for s in $OLD $NEW $SESS; do
    gcloud logging read "resource.type=cloud_run_revision AND resource.labels.service_name=$s AND timestamp>=\"$since\" AND httpRequest.requestUrl:\"/\"" --format=json --limit=5000 > "$WORK/logs-$s.json"
  done
  node "$HERE/logs.mjs" "$WORK/logs-$OLD.json" "$WORK/logs-$NEW.json" | tee "$KEEP/server-latency.txt"
  gcloud logging read "resource.type=cloud_run_revision AND resource.labels.service_name=$NEW AND timestamp>=\"$since\" AND textPayload:\"clock-in timing\"" --format='value(textPayload)' --limit=100 > "$KEEP/new-clockin-timing.txt" || true
  echo "LOGS DONE"
  ;;
cleanup)
  cd "$WORK"
  if [ -s states.txt ]; then
    { echo "DELETE FROM oauth_states WHERE state IN ("; sed "s/'/''/g; s/.*/'&'/" states.txt | paste -sd, -; echo ");"; } > states.sql
    psql "$(cat dburl)" -v ON_ERROR_STOP=1 -q -f states.sql
  fi
  # login states from runs that were stopped early: random, already expired, unusable
  since=$(sed 's/T/ /; s/Z$//' started_at)
  psql "$(cat dburl)" -v ON_ERROR_STOP=1 -c "DELETE FROM oauth_states WHERE created_at >= '$since' AND expires_at < now()"
  psql "$(cat dburl)" -v ON_ERROR_STOP=1 -f cleanup.sql
  mv backup_attendance.csv backup_employees.csv "$KEEP/" 2>/dev/null || true
  for s in $OLD $NEW $SESS; do
    gcloud run services describe "$s" --region "$REGION" --format='value(metadata.name)' > /dev/null 2>&1 && gcloud run services delete "$s" --region "$REGION" --quiet
  done
  gcloud artifacts docker images delete "$(new_image)" --delete-tags --quiet > /dev/null 2>&1 || echo "(test image already gone)"
  gcloud artifacts docker images delete "$(new_image)-p" --delete-tags --quiet > /dev/null 2>&1 || true
  rm -rf "$WORK"
  echo "remaining services: $(gcloud run services list --region "$REGION" --format='value(metadata.name)' | tr '\n' ' ')"
  echo "CLEANUP DONE"
  ;;
finish)
  # after cleanup: make sure both temporary services and the test image are gone, and no test rows are left
  for s in $OLD $NEW $SESS; do
    if gcloud run services describe "$s" --region "$REGION" --format='value(metadata.name)' > /dev/null 2>&1; then
      img=$(gcloud run services describe "$s" --region "$REGION" --format='value(spec.template.spec.containers[0].image)')
      gcloud run services delete "$s" --region "$REGION" --quiet
      case "$img" in *"/$NEW:speedtest"*) gcloud artifacts docker images delete "$img" --delete-tags --quiet > /dev/null 2>&1 && echo "deleted test image" ;; esac
    fi
  done
  tmp=$(mktemp -d)
  gcloud run services describe "$LIVE" --region "$REGION" --format=json > "$tmp/live.json"
  node -e 'const s=require(process.argv[1]);const e=s.spec.template.spec.containers[0].env.find(x=>x.name==="DATABASE_URL");process.stdout.write(e.value)' "$tmp/live.json" > "$tmp/dburl"
  # sessions the test runs may have created (they carry the test display names): back up, then delete
  q="FROM user_sessions WHERE sid LIKE 'speedtest-%' OR sess::text LIKE '%測速測試員%'"
  (cd "$KEEP" && psql "$(cat "$tmp/dburl")" -v ON_ERROR_STOP=1 -q -c "\\copy (SELECT * $q) TO 'backup_test_sessions.csv' CSV HEADER")
  psql "$(cat "$tmp/dburl")" -v ON_ERROR_STOP=1 -c "DELETE $q"
  echo "test rows left (employees, sessions, attendance):"
  psql "$(cat "$tmp/dburl")" -At -F ' ' -c "SELECT (SELECT count(*) FROM employees WHERE id_number LIKE 'SPEEDTEST-%'), (SELECT count(*) FROM user_sessions WHERE sid LIKE 'speedtest-%' OR sess::text LIKE '%測速測試員%'), (SELECT count(*) FROM temporary_attendance t JOIN employees e ON e.id = t.employee_id WHERE e.id_number LIKE 'SPEEDTEST-%')"
  rm -rf "$tmp"
  echo "test images left: $(gcloud artifacts docker images list "$(dirname "$(gcloud run services describe "$LIVE" --region "$REGION" --format='value(spec.template.spec.containers[0].image)')")" --format='value(package)' 2>/dev/null | grep -c "/$NEW\$" || true)"
  echo "remaining services: $(gcloud run services list --region "$REGION" --format='value(metadata.name)' | tr '\n' ' ')"
  echo "FINISH DONE"
  ;;
*) echo "unknown command"; exit 1 ;;
esac

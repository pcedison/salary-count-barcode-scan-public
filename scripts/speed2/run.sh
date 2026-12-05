#!/usr/bin/env bash
# Second speed round, run in Cloud Shell. Test data only; the live service is
# only read (its spec), never changed.
#   run.sh setup     build live + new commit in ~/speed2-work, start 3 private copies, add test employees
#   run.sh bench     time a remembered phone's scan on each copy (about 7 minutes; --quick skips the idle waits)
#   run.sh logs      server-side latency per request from Cloud Run logs
#   run.sh cleanup   back up and delete test rows, delete the 3 copies and the test image
set -euo pipefail
cmd=${1:?usage: run.sh setup|bench|logs|cleanup}
REGION=asia-east1
LIVE=salary-scan-standby
SVCS="salary-scan-st2-old salary-scan-st2-new salary-scan-st2-pool"
WORK=$HOME/speed2-work
KEEP=$HOME/speedtest-results/speed2
HERE=$(cd "$(dirname "$0")" && pwd)
GH=https://github.com/pcedison/salary-count-barcode-scan-public.git
umask 077
mkdir -p "$WORK" "$KEEP"
url_of() { gcloud run services describe "$1" --region "$REGION" --format='value(status.url)'; }
image_of() { cat "$WORK/image"; }

case "$cmd" in
setup)
  [ -s "$WORK/test_session_secret" ] || openssl rand -hex 32 > "$WORK/test_session_secret"
  gcloud run services describe "$LIVE" --region "$REGION" --format=json > "$WORK/live.json"
  rm -rf "$WORK/src"; git clone -q ~/scs "$WORK/src"; cd "$WORK/src"
  git checkout -q -b speed2 origin/liff-id
  git fetch -q "$GH" claude/cloudrun-cron-tick:gh-base perf/clockin-speed:gh-speed
  git -c user.name=Claude -c user.email=noreply@anthropic.com cherry-pick gh-base..gh-speed > /dev/null
  echo "head: $(git log --oneline -1)"
  if [ -d ~/golive-work/src/.git ]; then
    echo "live build tree: $(git -C ~/golive-work/src rev-parse HEAD^{tree})"
    echo "this minus new:  $(git rev-parse HEAD~1^{tree})"
  fi
  git diff --stat HEAD~1 HEAD | tail -1
  cd "$WORK"
  li=$(node -e 'console.log(require(process.argv[1]).spec.template.spec.containers[0].image)' "$WORK/live.json")
  IMAGE="${li%/*}/salary-scan-speedtest:speed2-$(git -C "$WORK/src" rev-parse --short HEAD)"
  echo "$IMAGE" > "$WORK/image"
  gcloud builds submit "$WORK/src" --tag "$IMAGE" --quiet > "$WORK/build.log" 2>&1 || { tail -30 "$WORK/build.log"; exit 1; }
  echo "build ok"
  node "$HERE/prepare.mjs" "$WORK/live.json" "$WORK" "$IMAGE"
  rm -f "$WORK/live.json"
  for f in old new pool; do gcloud run services replace "$WORK/$f.json" --region "$REGION" --quiet > /dev/null; rm -f "$WORK/$f.json"; done
  node "$HERE/seed.mjs" "$WORK" 15
  psql "$(cat "$WORK/dburl")" -v ON_ERROR_STOP=1 -q -f "$WORK/seed.sql"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$WORK/started_at"
  for s in $SVCS; do echo "$s ready: $(gcloud run services describe "$s" --region "$REGION" --format='value(status.conditions[0].status)')"; done
  echo "SETUP DONE"
  ;;
bench)
  tok=$(gcloud auth print-identity-token)
  urls=()
  for s in $SVCS; do
    u=$(url_of "$s"); urls+=("$u")
    code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $tok" "$u/live")
    [ "$code" = 200 ] || { echo "preflight: $s /live returned $code; stopping"; exit 1; }
  done
  echo "preflight ok"; date -u
  ID_TOKEN=$tok node "$HERE/bench.mjs" "$WORK" "${urls[@]}" ${2:-} 2>&1 | tee "$WORK/bench.log"
  cp "$WORK/results.jsonl" "$WORK/bench.log" "$KEEP/"
  echo "BENCH DONE"
  ;;
logs)
  since=$(cat "$WORK/started_at")
  for s in $SVCS; do
    gcloud logging read "resource.type=cloud_run_revision AND resource.labels.service_name=$s AND timestamp>=\"$since\" AND httpRequest.requestUrl:\"/\"" --format=json --limit=2000 > "$WORK/logs-$s.json"
  done
  node "$HERE/logs.mjs" $(for s in $SVCS; do echo "$WORK/logs-$s.json"; done) | tee "$KEEP/server-latency.txt"
  for s in $SVCS; do
    echo "== $s clock-in timing"
    gcloud logging read "resource.type=cloud_run_revision AND resource.labels.service_name=$s AND timestamp>=\"$since\" AND textPayload:\"clock-in timing\"" --format='value(textPayload)' --limit=50 | grep -o '"authMs[^}]*' | head -40
  done | tee "$KEEP/clockin-timing.txt"
  echo "LOGS DONE"
  ;;
cleanup)
  cd "$WORK"
  if [ -s cleanup.sql ]; then
    psql "$(cat dburl)" -v ON_ERROR_STOP=1 -f cleanup.sql
    mv backup_attendance.csv backup_employees.csv "$KEEP/" 2>/dev/null || true
  fi
  for s in $SVCS; do
    gcloud run services describe "$s" --region "$REGION" --format='value(metadata.name)' > /dev/null 2>&1 && gcloud run services delete "$s" --region "$REGION" --quiet
  done
  if [ -s image ]; then gcloud artifacts docker images delete "$(image_of)" --delete-tags --quiet > /dev/null 2>&1 && echo "deleted test image" || echo "(test image already gone)"; fi
  cd ~ && rm -rf "$WORK"
  echo "remaining services: $(gcloud run services list --region "$REGION" --format='value(metadata.name)' | tr '\n' ' ')"
  echo "live traffic: $(gcloud run services describe "$LIVE" --region "$REGION" --format='value(status.traffic[0].revisionName,status.traffic[0].percent)')"
  echo "CLEANUP DONE"
  ;;
*) echo "unknown command"; exit 1 ;;
esac

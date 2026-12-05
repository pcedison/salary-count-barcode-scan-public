#!/usr/bin/env bash
# Cold-start test in Cloud Shell: live image (probe every 3 s) vs perf/clockin-speed
# (bundled server, probe every 1 s, DB port 5432). Two private temporary services,
# no test rows written (only /ready and the /clock-in page are requested).
#   cold.sh setup        build the new version, create both services
#   cold.sh rounds N     N new revisions of each (each starts one new instance)
#   cold.sh hit          one request to each, after they have been idle (real cold start if the instance stopped)
#   cold.sh logs         cold-start timelines from Cloud Run logs
#   cold.sh cleanup      delete both services and the test image
set -euo pipefail
cmd=${1:?usage: cold.sh setup|rounds N|hit|logs|cleanup}
REGION=asia-east1
LIVE=salary-scan-standby
OLD=salary-scan-coldtest-old
NEW=salary-scan-coldtest-new
WORK=$HOME/coldtest-work
KEEP=$HOME/speedtest-results
HERE=$(cd "$(dirname "$0")" && pwd)
REPO_URL=https://github.com/pcedison/salary-count-barcode-scan-public
umask 077
mkdir -p "$WORK" "$KEEP"
[ -n "$(gcloud config get-value project 2>/dev/null)" ] || { echo "no gcloud project set"; exit 1; }
image() { local li; li=$(node -e 'const s=require(process.argv[1]);console.log(s.spec.template.spec.containers[0].image)' "$WORK/live.json"); echo "${li%/*}/salary-scan-coldtest:cold"; }
url_of() { gcloud run services describe "$1" --region "$REGION" --format='value(status.url)'; }
case "$cmd" in
setup)
  [ -s "$WORK/test_session_secret" ] || openssl rand -hex 32 > "$WORK/test_session_secret"
  gcloud run services describe "$LIVE" --region "$REGION" --format=json > "$WORK/live.json"
  IMAGE=$(image)
  rm -rf "$WORK/src"; git clone -q -b perf/clockin-speed --depth 1 "$REPO_URL" "$WORK/src"
  echo "building: $(git -C "$WORK/src" log --oneline -1)"
  gcloud builds submit "$WORK/src" --tag "$IMAGE" --quiet > "$WORK/build.log" 2>&1 || { tail -30 "$WORK/build.log"; exit 1; }
  echo "build ok"
  node "$HERE/prepare-cold.mjs" "$WORK/live.json" "$WORK" "$IMAGE"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$WORK/started_at"
  gcloud run services replace "$WORK/old.json" --region "$REGION" --quiet > /dev/null
  gcloud run services replace "$WORK/new.json" --region "$REGION" --quiet > /dev/null
  echo "old: $(url_of $OLD)"; echo "new: $(url_of $NEW)"
  echo "SETUP DONE"
  ;;
rounds)
  n=${2:-5}
  for i in $(seq 1 "$n"); do
    for s in $OLD $NEW; do
      gcloud run services update "$s" --region "$REGION" --update-env-vars "COLD_ROUND=$i-$(date +%s)" --quiet > /dev/null 2>&1
      echo "round $i: $s new revision ready"
    done
  done
  echo "ROUNDS DONE"
  ;;
hit)
  tok=$(gcloud auth print-identity-token)
  for s in $OLD $NEW; do
    u=$(url_of $s)
    ( curl -s -o /dev/null -H "Authorization: Bearer $tok" -w "$s %{http_code} total=%{time_total}s connect=%{time_connect}s ttfb=%{time_starttransfer}s\n" "$u/clock-in" | tee -a "$KEEP/cold-hits.txt" ) &
  done
  wait
  echo "HIT DONE $(date -u +%H:%M:%S)"
  ;;
logs)
  since=$(cat "$WORK/started_at")
  for s in $OLD $NEW; do
    gcloud logging read "resource.type=cloud_run_revision AND resource.labels.service_name=$s AND timestamp>=\"$since\" AND NOT httpRequest.requestUrl:\"/\"" --format=json --limit=5000 > "$WORK/cold-$s.json"
  done
  node "$HERE/coldlogs.mjs" "$WORK/cold-$OLD.json" "$WORK/cold-$NEW.json" | tee "$KEEP/cold-start.txt"
  echo "LOGS DONE"
  ;;
cleanup)
  for s in $OLD $NEW; do
    gcloud run services describe "$s" --region "$REGION" --format='value(metadata.name)' > /dev/null 2>&1 && gcloud run services delete "$s" --region "$REGION" --quiet
  done
  gcloud artifacts docker images delete "$(image)" --delete-tags --quiet > /dev/null 2>&1 || echo "(test image already gone)"
  rm -rf "$WORK"
  echo "remaining services: $(gcloud run services list --region "$REGION" --format='value(metadata.name)' | tr '\n' ' ')"
  echo "CLEANUP DONE"
  ;;
*) echo "unknown command"; exit 1 ;;
esac

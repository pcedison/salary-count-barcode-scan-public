#!/usr/bin/env bash
# Wake-up job before shifts for the live clock-in service (Cloud Shell).
#   warmup.sh check    count Cloud Scheduler jobs on this billing account (free tier: 3)
#   warmup.sh create   create clockin-warmup next to salary-cron-tick: GET /ready,
#                      Mon-Sat 07:25 07:55 15:25 15:55 17:25 17:55 Asia/Taipei
set -euo pipefail
cmd=${1:?usage: warmup.sh check|create}
REGION=asia-east1
LIVE=salary-scan-standby
JOB=clockin-warmup
SCHEDULE='25,55 7,15,17 * * 1-6'
P=$(gcloud config get-value project 2>/dev/null)
TOKEN=$(gcloud auth print-access-token)
api() { curl -s -H "Authorization: Bearer $TOKEN" "$1"; }
jobs_in_project() {
  local proj=$1 locs
  locs=$(api "https://cloudscheduler.googleapis.com/v1/projects/$proj/locations" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{(JSON.parse(s).locations||[]).forEach(l=>console.log(l.locationId))}catch{}})')
  for l in $locs; do
    api "https://cloudscheduler.googleapis.com/v1/projects/$proj/locations/$l/jobs" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{(JSON.parse(s).jobs||[]).forEach(j=>console.log(j.name.replace(/^projects\//,"")+" "+(j.schedule||"")+" "+(j.state||"")))}catch{}})'
  done
}
case "$cmd" in
check)
  ba=$(gcloud billing projects describe "$P" --format='value(billingAccountName)' 2>/dev/null || true)
  echo "billing account: ${ba:-unknown}"
  projects=$P
  if [ -n "$ba" ]; then
    projects=$(gcloud billing projects list --billing-account="${ba#billingAccounts/}" --format='value(projectId)' 2>/dev/null || echo "$P")
  fi
  echo "projects on it: $(echo $projects | tr '\n' ' ')"
  total=0
  for proj in $projects; do
    out=$(jobs_in_project "$proj")
    [ -n "$out" ] && echo "$out"
    total=$((total + $(printf '%s' "$out" | grep -c . || true)))
  done
  echo "scheduler jobs on billing account: $total (free: 3)"
  echo "CHECK DONE"
  ;;
create)
  loc=$(jobs_in_project "$P" | awk '$1 ~ /salary-cron-tick/ {split($1,a,"/"); print a[3]}' | head -1)
  loc=${loc:-$REGION}
  url=$(gcloud run services describe "$LIVE" --region "$REGION" --format='value(status.url)')
  if gcloud scheduler jobs describe "$JOB" --location "$loc" > /dev/null 2>&1; then echo "$JOB already exists in $loc"; else
    gcloud scheduler jobs create http "$JOB" --location "$loc" \
      --schedule "$SCHEDULE" --time-zone 'Asia/Taipei' \
      --uri "$url/ready" --http-method GET \
      --attempt-deadline 60s --max-retry-attempts 0 \
      --description 'Wake the clock-in service before shifts (GET /ready only, no data changes)' > /dev/null
  fi
  gcloud scheduler jobs describe "$JOB" --location "$loc" --format='value(name,schedule,timeZone,httpTarget.uri,httpTarget.httpMethod,state)'
  echo "salary-cron-tick unchanged:"; jobs_in_project "$P" | grep salary-cron-tick || true
  echo "CREATE DONE"
  ;;
*) echo "unknown command"; exit 1 ;;
esac

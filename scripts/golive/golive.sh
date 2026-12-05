#!/usr/bin/env bash
# Put the speed version on salary-scan-standby with no downtime.
#   golive.sh src      clone ~/scs (read only), branch from liff-id, add the speed commits
#   golive.sh build    build the image
#   golive.sh stage    add it as a no-traffic revision tagged "speed"
#   golive.sh switch   send 100% of traffic to it
#   golive.sh rollback send 100% back to the revision that served before
set -euo pipefail
SVC=salary-scan-standby; REGION=asia-east1
WORK=~/golive-work; mkdir -p "$WORK"; chmod 700 "$WORK"
SPEED_REF=perf/clockin-speed; BASE_REF=claude/cloudrun-cron-tick
GH=https://github.com/pcedison/salary-count-barcode-scan-public.git
desc() { gcloud run services describe $SVC --region $REGION --format=json > "$WORK/live.json"; chmod 600 "$WORK/live.json"; }
case "${1:-}" in
src)
  rm -rf "$WORK/src"; git clone -q ~/scs "$WORK/src"; cd "$WORK/src"
  git checkout -q -b golive origin/liff-id
  git fetch -q "$GH" "$BASE_REF:gh-base" "$SPEED_REF:gh-speed"
  git -c user.name=Claude -c user.email=noreply@anthropic.com cherry-pick gh-base..gh-speed > /dev/null
  echo "liff-id tree: $(git rev-parse origin/liff-id^{tree})"
  echo "golive head:  $(git log --oneline -1)"
  echo "golive tree:  $(git rev-parse HEAD^{tree})"
  git log --oneline origin/liff-id..HEAD ;;
build)
  desc; li=$(node -e 'console.log(require(process.argv[1]).spec.template.spec.containers[0].image)' "$WORK/live.json")
  sha=$(git -C "$WORK/src" rev-parse --short HEAD); IMAGE="${li%/*}/$SVC:speed-$sha"; echo "$IMAGE" > "$WORK/image"
  gcloud builds submit "$WORK/src" --tag "$IMAGE" --quiet > "$WORK/build.log" 2>&1 || { tail -30 "$WORK/build.log"; exit 1; }
  echo "built $IMAGE" ;;
stage)
  desc; IMAGE=$(cat "$WORK/image"); sha=${IMAGE##*speed-}
  echo "$SVC-speed-$sha" > "$WORK/newrev"
  node "$(dirname "$0")/prepare.mjs" "$WORK/live.json" "$WORK/stage.json" "$IMAGE" "$(cat "$WORK/newrev")" "${TAG:-speed}"
  node -e 'const s=require(process.argv[1]);const t=s.spec.traffic.find(x=>x.percent>0);require("fs").writeFileSync(process.argv[2],t.revisionName)' "$WORK/live.json" "$WORK/previous"
  gcloud run services replace "$WORK/stage.json" --region $REGION --quiet 2>&1 | grep -v -i "env\|secret" | tail -6
  rm -f "$WORK/stage.json"
  echo "previous: $(cat "$WORK/previous")"
  gcloud run services describe $SVC --region $REGION --format='value(status.traffic)' | tr ';' '\n' | sed 's/^/  /' ;;
switch)
  gcloud run services update-traffic $SVC --region $REGION --to-revisions "$(cat "$WORK/newrev")=100" --quiet 2>&1 | tail -4 ;;
rollback)
  gcloud run services update-traffic $SVC --region $REGION --to-revisions "$(cat "$WORK/previous")=100" --quiet 2>&1 | tail -4 ;;
*) echo "usage: golive.sh src|build|stage|switch|rollback"; exit 2 ;;
esac

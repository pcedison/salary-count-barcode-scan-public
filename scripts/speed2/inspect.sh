#!/usr/bin/env bash
# Read only: who called the live service between two UTC times, and one
# employee's rows for one day. Usage: inspect.sh <fromUTC> <toUTC> <employeeId> <YYYY/MM/DD>
set -euo pipefail
FROM=$1; TO=$2; EMP=$3; DAY=$4
REGION=asia-east1; LIVE=salary-scan-standby
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
gcloud logging read "resource.type=cloud_run_revision AND resource.labels.service_name=$LIVE AND timestamp>=\"$FROM\" AND timestamp<=\"$TO\" AND (httpRequest.requestUrl:\"clock-in\" OR httpRequest.requestUrl:\"/api/line\" OR textPayload:\"clock-in\" OR jsonPayload.message:\"clock-in\" OR textPayload:\"LINE\")" --format=json --limit=300 > "$tmp/logs.json"
node -e '
const rows=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).reverse();
for(const r of rows){
  const h=r.httpRequest; const rev=r.resource.labels.revision_name.replace("salary-scan-standby-","");
  if(h){const u=new URL(h.requestUrl);console.log(r.timestamp.slice(11,19),rev,h.requestMethod,u.pathname+(u.search?"?"+[...u.searchParams.keys()].join("&"):""),h.status,h.latency,"ip="+h.remoteIp,"ua="+(h.userAgent||"").slice(0,110),"ref="+(h.referer||"").replace(/\?.*/,""));}
  else {const t=(r.textPayload||JSON.stringify(r.jsonPayload||{})).replace(/U[0-9a-f]{32}/g,"U…").slice(0,220);console.log(r.timestamp.slice(11,19),rev,"LOG",t);}
}' "$tmp/logs.json"
gcloud run services describe "$LIVE" --region "$REGION" --format=json > "$tmp/live.json"
node -e 'const s=require(process.argv[1]);process.stdout.write(s.spec.template.spec.containers[0].env.find(x=>x.name==="DATABASE_URL").value)' "$tmp/live.json" > "$tmp/dburl"
echo "== rows for employee $EMP on $DAY"
psql "$(cat "$tmp/dburl")" -At -F ' | ' -c "SELECT * FROM temporary_attendance WHERE employee_id=$EMP AND date::text LIKE '%$DAY%' ORDER BY id" 2>&1 | sed 's/U[0-9a-f]\{32\}/U…/g'
psql "$(cat "$tmp/dburl")" -At -c "SELECT column_name FROM information_schema.columns WHERE table_name='temporary_attendance' ORDER BY ordinal_position" | paste -sd' '
echo INSPECT-DONE

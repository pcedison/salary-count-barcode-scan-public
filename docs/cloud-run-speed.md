# Cloud Run settings for a fast clock-in

The code on `perf/clockin-speed` makes a warm clock-in take about one database
round trip. These settings outside the code are what the measurements assumed.
None of them is applied automatically; each is a deploy-time change.

## Startup probe every second

Cloud Run sends no traffic to a new instance until its startup probe passes. With
a 3-second period, a server that is ready just after a check waits up to 3 more
seconds (measured on 2026-12-04: listening at 21.4 s, probe passed at 23.9 s).
Check every second instead:

```
gcloud run services update SERVICE --region asia-east1 \
  --startup-probe=httpGet.path=/ready,periodSeconds=1,timeoutSeconds=1,failureThreshold=240
```

`/ready` answers without touching the session store. `failureThreshold` times
`periodSeconds` keeps the 240-second window Cloud Run allows.

## Database URL on port 5432

Prepared statements (server/db.ts) are only used when DATABASE_URL does not
point at the Supabase transaction pooler on port 6543. Use the session pooler on
port 5432 for the clock-in to cost one round trip.

## Wake-up before shifts

A cold start costs 3–6 seconds. A Cloud Scheduler job that requests `/ready` a
few minutes before people clock in keeps the first scans warm. Times and job
count are agreed with the owner before any job is created; the free tier is
three jobs per billing account, and the monthly-payroll job is one of them.

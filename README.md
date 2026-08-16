# Logs Demo Submission

A **deliberately minimal** implementation of the Log Ingestion and Query Service
contract, used to exercise the load-generator portal end to end. It is correct
on the API contract and intentionally *unoptimised* — one B-tree index, JSONB
attributes, no batching layer, no partitioning, no rollups. Expect a low
performance score. It exists to watch the evaluator pipeline run, not to show
interns how to solve the assignment.

## Run it

```bash
docker compose up
curl http://localhost:8080/health
```

## Contract coverage

| Endpoint | Notes |
|---|---|
| `GET /health` | 200 only after the DB connection is up and migrations applied |
| `POST /logs` | `{ "logs": [...] }`, per-entry validation, `{accepted, rejected:[{index, reason}]}`, 400 when all entries are rejected or the body is malformed |
| `GET /logs` | `service`, `level`, `since`, `until`, `attr.<key>`, `q`, `limit` (1–1000), opaque `cursor`; sorted `ts DESC, id DESC` |
| `GET /logs/aggregate` | required `since`/`until`/`bucket` (`1m`,`5m`,`1h`,`1d`), optional `group_by=service\|level`, rows of `{start, group, count}` ascending |

Validation: ISO-8601 timestamps, no more than five minutes in the future, level
in `debug|info|warn|error`, non-empty `service`/`message`, flat `attributes`
with string/number/boolean values only.

## Design notes

- **Attributes**: a single `JSONB` column. `attr.<key>` filters compile to
  `attributes ->> $n = $m`, always parameterised. No GIN index — that is one of
  the first things a real submission should add.
- **Pagination**: keyset on `(ts, id)`; the cursor is a base64url
  `{ts, id}` pair, validated on the way back in.
- **SQL safety**: every user value is a placeholder. The only interpolated
  strings are the bucket width and `group_by` column, both from fixed
  allowlists.
- **Retention**: a `DELETE` older than `RETENTION_DAYS` (default 30) every
  `RETENTION_INTERVAL_MS` (default 60 s). Naive on purpose — no partition drop.

## Known limitations

- Single index (`ts DESC, id DESC`); attribute and `q` filters are sequential scans.
- Inserts are one multi-row `INSERT` per request; no write batching or copy path.
- Retention uses `DELETE`, which bloats the table under sustained load.
- No auth, no rate limiting, no metrics — all optional features are absent, so
  `docker compose up` with no configuration is the plain core service.

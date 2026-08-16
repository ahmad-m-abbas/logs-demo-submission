import { SQL } from "bun";

const sql = new SQL(
  process.env.DATABASE_URL ??
    "postgres://logs:logs@postgres:5432/logs",
  { max: 8 },
);

const LEVELS = new Set(["debug", "info", "warn", "error"]);
const BUCKETS: Record<string, string> = {
  "1m": "1 minute",
  "5m": "5 minutes",
  "1h": "1 hour",
  "1d": "1 day",
};
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS ?? 30);
const RETENTION_INTERVAL_MS = Number(process.env.RETENTION_INTERVAL_MS ?? 60_000);

let ready = false;

// --- migrations -------------------------------------------------------------

for (let attempt = 1; ; attempt++) {
  try {
    await sql`SELECT 1`;
    break;
  } catch (error) {
    if (attempt >= 60) throw error;
    console.log(`waiting for postgres (attempt ${attempt})`);
    await Bun.sleep(1000);
  }
}

await sql`
  CREATE TABLE IF NOT EXISTS logs (
    id          BIGSERIAL PRIMARY KEY,
    ts          TIMESTAMPTZ NOT NULL,
    level       TEXT        NOT NULL,
    service     TEXT        NOT NULL,
    message     TEXT        NOT NULL,
    attributes  JSONB       NOT NULL DEFAULT '{}'::jsonb
  )
`;
// Deliberately minimal indexing: this is a demo submission, not a reference
// solution. It is correct on the contract and slow under load on purpose.
await sql`CREATE INDEX IF NOT EXISTS logs_ts_id_idx ON logs (ts DESC, id DESC)`;
ready = true;
console.log("migrations applied; service ready");

// --- retention --------------------------------------------------------------

setInterval(() => {
  sql`DELETE FROM logs WHERE ts < now() - make_interval(days => ${RETENTION_DAYS})`
    .then((r: unknown[]) => {
      if (Array.isArray(r) && r.length) console.log(`retention: deleted rows`);
    })
    .catch((e: unknown) => console.error("retention failed", e));
}, RETENTION_INTERVAL_MS);

// --- helpers ----------------------------------------------------------------

const json = (body: unknown, status = 200) =>
  Response.json(body as never, { status });
const bad = (message: string) => json({ error: message }, 400);

function validate(entry: unknown, nowMs: number): string | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry))
    return "entry must be an object";
  const e = entry as Record<string, unknown>;

  if (typeof e.timestamp !== "string") return "timestamp is required";
  const ts = Date.parse(e.timestamp);
  if (Number.isNaN(ts)) return `invalid timestamp: '${e.timestamp}'`;
  if (ts > nowMs + 5 * 60_000) return "timestamp is more than five minutes in the future";

  if (typeof e.level !== "string" || !LEVELS.has(e.level))
    return `invalid level: '${String(e.level)}'`;
  if (typeof e.service !== "string" || !e.service.trim())
    return "service must be a non-empty string";
  if (typeof e.message !== "string" || !e.message.trim())
    return "message must be a non-empty string";

  if (e.attributes !== undefined) {
    if (!e.attributes || typeof e.attributes !== "object" || Array.isArray(e.attributes))
      return "attributes must be a flat object";
    for (const [key, value] of Object.entries(e.attributes as object)) {
      const t = typeof value;
      if (t !== "string" && t !== "number" && t !== "boolean")
        return `attribute '${key}' must be a string, number, or boolean`;
    }
  }
  return null;
}

function encodeCursor(ts: string, id: string) {
  return Buffer.from(JSON.stringify({ ts, id })).toString("base64url");
}
function decodeCursor(raw: string): { ts: string; id: string } | null {
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString());
    if (typeof v?.ts !== "string" || typeof v?.id !== "string") return null;
    if (Number.isNaN(Date.parse(v.ts))) return null;
    if (!/^\d+$/.test(v.id)) return null;
    return v;
  } catch {
    return null;
  }
}

/** Shared filter parsing for GET /logs and GET /logs/aggregate. */
function parseFilters(url: URL) {
  const service = url.searchParams.get("service");
  const level = url.searchParams.get("level");
  const q = url.searchParams.get("q");
  const since = url.searchParams.get("since");
  const until = url.searchParams.get("until");

  if (level !== null && !LEVELS.has(level)) return { error: `invalid level: '${level}'` };
  if (since !== null && Number.isNaN(Date.parse(since))) return { error: "invalid since" };
  if (until !== null && Number.isNaN(Date.parse(until))) return { error: "invalid until" };
  if (since && until && Date.parse(until) < Date.parse(since))
    return { error: "until must not be earlier than since" };

  const attributes: Array<[string, string]> = [];
  for (const [key, value] of url.searchParams.entries())
    if (key.startsWith("attr.")) {
      const name = key.slice(5);
      if (!name) return { error: "attribute filter requires a key" };
      attributes.push([name, value]);
    }

  return { service, level, q, since, until, attributes };
}

type Filters = Exclude<ReturnType<typeof parseFilters>, { error: string }>;

/** Builds the shared WHERE clause with parameter placeholders (never interpolation). */
function where(f: Filters, params: unknown[]) {
  const clauses: string[] = [];
  if (f.service) clauses.push(`service = $${params.push(f.service)}`);
  if (f.level) clauses.push(`level = $${params.push(f.level)}`);
  if (f.since) clauses.push(`ts >= $${params.push(f.since)}`);
  if (f.until) clauses.push(`ts < $${params.push(f.until)}`);
  if (f.q) clauses.push(`message ILIKE '%' || $${params.push(f.q)} || '%'`);
  for (const [key, value] of f.attributes)
    clauses.push(`attributes ->> $${params.push(key)} = $${params.push(value)}`);
  return clauses;
}

// --- server -----------------------------------------------------------------

Bun.serve({
  port: 8080,
  hostname: "0.0.0.0",
  idleTimeout: 60,
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/health")
      return ready ? json({ status: "ok" }) : json({ status: "starting" }, 503);

    if (url.pathname === "/logs" && request.method === "POST")
      return ingest(request);

    if (url.pathname === "/logs" && request.method === "GET")
      return query(url);

    if (url.pathname === "/logs/aggregate" && request.method === "GET")
      return aggregate(url);

    return json({ error: "not found" }, 404);
  },
});

console.log("listening on :8080");

async function ingest(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return bad("malformed JSON body");
  }
  if (!body || typeof body !== "object" || !Array.isArray((body as any).logs))
    return bad("body must be an object with a 'logs' array");

  const entries = (body as { logs: unknown[] }).logs;
  if (entries.length === 0) return bad("'logs' must not be empty");

  const now = Date.now();
  const rejected: Array<{ index: number; reason: string }> = [];
  const accepted: Array<Record<string, unknown>> = [];

  entries.forEach((entry, index) => {
    const reason = validate(entry, now);
    if (reason) return void rejected.push({ index, reason });
    const e = entry as Record<string, unknown>;
    accepted.push({
      ts: e.timestamp,
      level: e.level,
      service: e.service,
      message: e.message,
      attributes: e.attributes ?? {},
    });
  });

  if (accepted.length === 0) return json({ accepted: 0, rejected }, 400);

  const params: unknown[] = [];
  const values = accepted
    .map(
      (row) =>
        `($${params.push(row.ts)},$${params.push(row.level)},$${params.push(
          row.service,
        )},$${params.push(row.message)},$${params.push(JSON.stringify(row.attributes))}::jsonb)`,
    )
    .join(",");

  try {
    await sql.unsafe(
      `INSERT INTO logs (ts, level, service, message, attributes) VALUES ${values}`,
      params,
    );
  } catch (error) {
    console.error("insert failed", error);
    return json({ error: "ingestion failed" }, 503);
  }

  return json({ accepted: accepted.length, rejected });
}

async function query(url: URL): Promise<Response> {
  const filters = parseFilters(url);
  if ("error" in filters) return bad(String(filters.error));

  const rawLimit = url.searchParams.get("limit");
  let limit = 100;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) return bad("limit must be an integer");
    limit = Number(rawLimit);
    if (limit < 1 || limit > 1000) return bad("limit must be between 1 and 1000");
  }

  const params: unknown[] = [];
  const clauses = where(filters, params);

  const rawCursor = url.searchParams.get("cursor");
  if (rawCursor !== null) {
    const cursor = decodeCursor(rawCursor);
    if (!cursor) return bad("invalid cursor");
    clauses.push(
      `(ts, id) < ($${params.push(cursor.ts)}::timestamptz, $${params.push(cursor.id)}::bigint)`,
    );
  }

  const sqlText =
    `SELECT id, ts, level, service, message, attributes FROM logs` +
    (clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "") +
    ` ORDER BY ts DESC, id DESC LIMIT $${params.push(limit + 1)}`;

  const rows = (await sql.unsafe(sqlText, params)) as Array<Record<string, any>>;
  const page = rows.slice(0, limit);
  const last = page.at(-1);

  return json({
    logs: page.map((row) => ({
      id: String(row.id),
      timestamp: new Date(row.ts).toISOString(),
      level: row.level,
      service: row.service,
      message: row.message,
      attributes: row.attributes,
    })),
    next_cursor:
      rows.length > limit && last
        ? encodeCursor(new Date(last.ts).toISOString(), String(last.id))
        : null,
  });
}

async function aggregate(url: URL): Promise<Response> {
  const filters = parseFilters(url);
  if ("error" in filters) return bad(String(filters.error));

  const bucket = url.searchParams.get("bucket");
  if (!filters.since) return bad("since is required");
  if (!filters.until) return bad("until is required");
  if (!bucket || !(bucket in BUCKETS))
    return bad(`invalid bucket: '${String(bucket)}'`);

  const groupBy = url.searchParams.get("group_by");
  if (groupBy !== null && groupBy !== "service" && groupBy !== "level")
    return bad(`invalid group_by: '${groupBy}'`);

  const params: unknown[] = [];
  const clauses = where(filters, params);
  const width = BUCKETS[bucket];
  // `width` and `groupBy` come from fixed allowlists, never from raw input.
  const groupColumn = groupBy ?? "NULL::text";

  const sqlText =
    `SELECT date_trunc('${width.split(" ")[1]}', ts) AS start, ${groupColumn} AS grp, count(*)::bigint AS count
     FROM logs WHERE ${clauses.join(" AND ")}
     GROUP BY 1, 2 ORDER BY 1 ASC`;

  // date_trunc has no "5 minutes" unit; bucket 5m needs explicit arithmetic.
  const fiveMinute =
    `SELECT to_timestamp(floor(extract(epoch FROM ts) / 300) * 300) AS start, ${groupColumn} AS grp, count(*)::bigint AS count
     FROM logs WHERE ${clauses.join(" AND ")}
     GROUP BY 1, 2 ORDER BY 1 ASC`;

  const rows = (await sql.unsafe(
    bucket === "5m" ? fiveMinute : sqlText,
    params,
  )) as Array<Record<string, any>>;

  return json({
    buckets: rows.map((row) => ({
      start: new Date(row.start).toISOString(),
      group: row.grp ?? null,
      count: Number(row.count),
    })),
  });
}

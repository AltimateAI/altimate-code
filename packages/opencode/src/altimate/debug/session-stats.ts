// altimate_change start — debug report: session statistics from the database, read-only, no content
/**
 * Counts over the last DAYS days of sessions: how many there were, how many still carry the
 * `New session - <time>` placeholder title, how many ended in an error, the median time to the
 * first output of a session's first turn, and failed replies by error class and HTTP status.
 *
 * Opened read-only through `bun:sqlite` directly: `Database.Client` runs migrations and takes the
 * setup lock, which a diagnostic must not do. Only ids, times and structural JSON fields are read
 * (`$.role`, `$.parentID`, `$.error.name`, `$.error.data.statusCode`, a part's `$.type`); titles
 * are matched inside SQL and never returned, and no message or part text leaves the query.
 */
import { Database } from "bun:sqlite"
import type { SessionStats } from "./report"

export const SESSION_DAYS = 14
const DAY_MS = 86_400_000
/** A user cancelling a reply is not a failure. */
const NOT_A_FAILURE = "MessageAbortedError"

/** `New session - 2026-11-30T10:00:00.000Z`, as SQLite GLOB (see `Session.isDefaultTitle`). */
const PLACEHOLDER_GLOB =
  "New session - [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z"

export function median(values: number[]): number | undefined {
  if (!values.length) return undefined
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2)
}

export function sessionStats(dbPath: string, now = Date.now(), days = SESSION_DAYS): SessionStats {
  const base: SessionStats = {
    db: dbPath,
    days,
    sessions: 0,
    placeholderTitles: 0,
    endedInError: 0,
    providerErrors: [],
  }
  let db: Database
  try {
    db = new Database(dbPath, { readonly: true })
  } catch (err) {
    return { ...base, error: `could not open (${(err as { code?: string }).code ?? (err as Error).name ?? "Error"})` }
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    const since = now - days * DAY_MS
    // Top-level sessions only: a subagent's child session gets its own title prefix and no title request.
    const top = "SELECT id FROM session WHERE parent_id IS NULL AND time_created >= $since"
    const counts = db
      .query<{ sessions: number; placeholder: number }, { $since: number; $glob: string }>(
        `SELECT count(*) AS sessions, coalesce(sum(title GLOB $glob), 0) AS placeholder
           FROM session WHERE parent_id IS NULL AND time_created >= $since`,
      )
      .get({ $since: since, $glob: PLACEHOLDER_GLOB })
    const ended = db
      .query<{ n: number }, { $since: number; $aborted: string }>(
        `SELECT count(*) AS n FROM (
           SELECT json_extract(m.data, '$.error.name') AS err,
                  row_number() OVER (PARTITION BY m.session_id ORDER BY m.time_created DESC, m.id DESC) AS rn
             FROM message m WHERE m.session_id IN (${top}) AND json_extract(m.data, '$.role') = 'assistant'
         ) WHERE rn = 1 AND err IS NOT NULL AND err != $aborted`,
      )
      .get({ $since: since, $aborted: NOT_A_FAILURE })
    // Failed replies in every session of the window, subagents' included: their requests fail the same way.
    const errors = db
      .query<
        { name: string | null; status: number | null; n: number; last: number },
        { $since: number; $aborted: string }
      >(
        `SELECT json_extract(m.data, '$.error.name') AS name, json_extract(m.data, '$.error.data.statusCode') AS status,
                count(*) AS n, max(m.time_created) AS last
           FROM message m
          WHERE m.session_id IN (SELECT id FROM session WHERE time_created >= $since)
            AND json_extract(m.data, '$.role') = 'assistant'
            AND json_extract(m.data, '$.error.name') IS NOT NULL
            AND json_extract(m.data, '$.error.name') != $aborted
          GROUP BY name, status ORDER BY n DESC`,
      )
      .all({ $since: since, $aborted: NOT_A_FAILURE })
    // First output (text, reasoning or a tool call) of the reply to each session's first user message. The
    // assistant row itself is created within milliseconds of the request, long before the model answers.
    const latencies = db
      .query<{ ms: number | null }, { $since: number }>(
        `WITH first_user AS (
           -- One message per session, ties on the millisecond broken by id, so a queued second turn is never used.
           SELECT session_id, id, time_created FROM (
             SELECT m.session_id, m.id, m.time_created,
                    row_number() OVER (PARTITION BY m.session_id ORDER BY m.time_created, m.id) AS rn
               FROM message m
              WHERE m.session_id IN (${top}) AND json_extract(m.data, '$.role') = 'user'
           ) WHERE rn = 1
         )
         SELECT min(p.time_created) - f.time_created AS ms
           FROM first_user f
           JOIN message a ON a.session_id = f.session_id AND json_extract(a.data, '$.parentID') = f.id
           JOIN part p ON p.message_id = a.id AND json_extract(p.data, '$.type') IN ('text', 'reasoning', 'tool')
          GROUP BY f.session_id`,
      )
      .all({ $since: since })
    return {
      ...base,
      sessions: counts?.sessions ?? 0,
      placeholderTitles: counts?.placeholder ?? 0,
      endedInError: ended?.n ?? 0,
      medianFirstResponseMs: median(
        latencies.map((r) => r.ms).filter((v): v is number => typeof v === "number" && v >= 0),
      ),
      providerErrors: errors.map((e) => ({
        errorType: typeof e.name === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(e.name) ? e.name : "Error",
        ...(typeof e.status === "number" ? { status: e.status } : {}),
        count: e.n,
        lastAt: new Date(e.last).toISOString(),
      })),
    }
  } catch (err) {
    return { ...base, error: `could not be read (${(err as Error).name ?? "Error"})` }
  } finally {
    db.close()
  }
}
// altimate_change end

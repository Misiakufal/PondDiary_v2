import { randomUUID } from "node:crypto";
import { analysisDelayMs, previousMonth } from "./analysis.mjs";
import { parameters } from "./public/parameters.mjs";

export function createAnalysisStore(db, { clock = Date.now, uuid = randomUUID } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS analysis_batches (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, created INTEGER NOT NULL,
      last_activity INTEGER NOT NULL, due INTEGER NOT NULL, state TEXT NOT NULL,
      snapshot TEXT, model TEXT, response_id TEXT, request_started INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0, poll_errors INTEGER NOT NULL DEFAULT 0,
      next_run INTEGER NOT NULL, error TEXT, entry_id TEXT
    );
    CREATE TABLE IF NOT EXISTS analysis_members (entry_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, saved INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS analysis_members_batch ON analysis_members(batch_id);
    CREATE TABLE IF NOT EXISTS analysis_outbox (
      batch_id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, next_run INTEGER NOT NULL, error TEXT
    );
    CREATE TABLE IF NOT EXISTS analysis_cancellations (response_id TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0);
  `);
  const byId = db.prepare("SELECT * FROM analysis_batches WHERE id = ?");
  const current = job => {
    const stored = byId.get(job.id);
    return stored && stored.revision === job.revision && !["ready", "cancelled"].includes(stored.state);
  };
  const unpack = job => job && { ...job, snapshot: job.snapshot ? JSON.parse(job.snapshot) : null };
  const transaction = fn => {
    db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  return {
    current,
    changed(entryId, { isNew = false, deleted = false } = {}) {
      let job = isNew
        ? db.prepare("SELECT * FROM analysis_batches WHERE state IN ('waiting', 'generating', 'failed') ORDER BY created DESC LIMIT 1").get()
        : db.prepare("SELECT b.* FROM analysis_batches b JOIN analysis_members m ON b.id = m.batch_id WHERE m.entry_id = ?").get(entryId);
      if (!isNew && (!job || ["ready", "cancelled"].includes(job.state))) return;
      const now = clock();
      if (!job) {
        const id = uuid();
        db.prepare("INSERT INTO analysis_batches (id, revision, created, last_activity, due, state, next_run) VALUES (?, 0, ?, ?, ?, 'waiting', ?)")
          .run(id, now, now, now + analysisDelayMs, now + analysisDelayMs);
        job = byId.get(id);
      }
      if (job.response_id) db.prepare("INSERT OR IGNORE INTO analysis_cancellations (response_id) VALUES (?)").run(job.response_id);
      if (deleted) db.prepare("DELETE FROM analysis_members WHERE entry_id = ?").run(entryId);
      else db.prepare("INSERT INTO analysis_members (entry_id, batch_id, saved) VALUES (?, ?, ?) ON CONFLICT(entry_id) DO UPDATE SET saved=excluded.saved").run(entryId, job.id, now);
      const count = db.prepare("SELECT count(*) AS count FROM analysis_members WHERE batch_id = ?").get(job.id).count;
      db.prepare(`UPDATE analysis_batches SET revision=revision+1, last_activity=?, due=?, next_run=?, state=?,
        snapshot=NULL, model=NULL, response_id=NULL, request_started=NULL, attempts=0, poll_errors=0, error=NULL WHERE id=?`)
        .run(now, now + analysisDelayMs, now + analysisDelayMs, count ? "waiting" : "cancelled", job.id);
    },
    due: () => unpack(db.prepare("SELECT * FROM analysis_batches WHERE state IN ('waiting', 'generating') AND next_run <= ? ORDER BY due LIMIT 1").get(clock())),
    get: id => unpack(byId.get(id)),
    snapshot(job, pondContext) {
      const capturedAt = new Date(clock()).toISOString();
      const from = previousMonth(capturedAt);
      const waterTests = db.prepare(`SELECT e.*, m.saved FROM entries e JOIN analysis_members m ON e.id=m.entry_id
        WHERE m.batch_id=? AND e.kind='test' ORDER BY e.created, e.id`).all(job.id).map(row => {
        const p = JSON.parse(row.payload);
        return { id: row.id, parameter: p.parameter, label: parameters[p.parameter].label, unit: parameters[p.parameter].unit || null,
          value: p.value, measuredAt: row.occurred, enteredAt: row.created, lastSavedAt: new Date(row.saved).toISOString(), notes: p.notes };
      });
      const treatments = db.prepare(`SELECT e.* FROM entries e WHERE kind='treatment' AND occurred>=? AND occurred<=? ORDER BY occurred, created, id`)
        .all(from, capturedAt).map(row => {
          const p = JSON.parse(row.payload);
          const product = db.prepare("SELECT description FROM products WHERE id=?").get(p.productId);
          return { id: row.id, occurred: row.occurred, productName: p.productName, dose: p.dose, notes: p.notes, libraryDescription: product?.description ?? null };
        });
      return { schemaVersion: 1, batchId: job.id, batchRevision: job.revision, capturedAt,
        lastResultSavedAt: new Date(job.last_activity).toISOString(), pondContext, waterTests,
        missingParameters: Object.keys(parameters).filter(key => !waterTests.some(test => test.parameter === key)),
        treatmentPeriod: { from, to: capturedAt }, treatments };
    },
    begin(job, snapshot, model) {
      if (!current(job)) return false;
      db.prepare(`UPDATE analysis_batches SET state='generating', snapshot=?, model=?, request_started=?, attempts=attempts+1,
        next_run=?, error=NULL WHERE id=?`).run(JSON.stringify(snapshot), model, clock(), clock() + 120000, job.id);
      return true;
    },
    submitted(job, responseId) {
      if (!current(job)) {
        db.prepare("INSERT OR IGNORE INTO analysis_cancellations (response_id) VALUES (?)").run(responseId);
        return false;
      }
      db.prepare("UPDATE analysis_batches SET response_id=?, next_run=?, error=NULL WHERE id=?").run(responseId, clock() + 30000, job.id);
      return true;
    },
    defer(job, message, delay = 60000) {
      if (current(job)) db.prepare("UPDATE analysis_batches SET next_run=?, error=? WHERE id=?").run(clock() + delay, message, job.id);
    },
    pollAgain(job) {
      if (current(job)) db.prepare("UPDATE analysis_batches SET next_run=?, poll_errors=0, error=NULL WHERE id=?").run(clock() + 30000, job.id);
    },
    pollError(job, message) {
      if (!current(job)) return;
      const errors = byId.get(job.id).poll_errors + 1;
      db.prepare("UPDATE analysis_batches SET poll_errors=?, next_run=?, state=?, error=? WHERE id=?")
        .run(errors, clock() + Math.min(errors * 60000, 300000), errors >= 6 ? "failed" : "generating", message, job.id);
    },
    failed(job, message, { clearResponse = false } = {}) {
      if (current(job)) db.prepare(`UPDATE analysis_batches SET state='failed', error=?, response_id=CASE WHEN ? THEN NULL ELSE response_id END WHERE id=?`)
        .run(message, Number(clearResponse), job.id);
    },
    rejected(job, message) {
      if (!current(job)) return;
      const attempts = byId.get(job.id).attempts;
      db.prepare("UPDATE analysis_batches SET state=?, request_started=NULL, error=?, next_run=? WHERE id=?")
        .run(attempts >= 3 ? "failed" : "waiting", message, clock() + attempts * 300000, job.id);
    },
    complete(job, result, response) {
      if (!current(job)) return null;
      return transaction(() => {
        const stored = unpack(byId.get(job.id));
        const now = new Date(clock()).toISOString();
        const entryId = uuid();
        const payload = {
          title: `Analiza wody — ${new Intl.DateTimeFormat("pl-PL", { dateStyle: "long", timeZone: stored.snapshot.pondContext.timeZone || "UTC" }).format(new Date(now))}`,
          description: result.description, tags: ["analiza"],
          analysis: { batchId: job.id, batchRevision: job.revision, generatedAt: now, model: response.model || stored.model, responseId: response.id }
        };
        db.prepare("INSERT INTO entries (id, kind, occurred, payload, image, created) VALUES (?, 'event', ?, ?, NULL, ?)").run(entryId, now, JSON.stringify(payload), now);
        db.prepare("UPDATE analysis_batches SET state='ready', entry_id=?, error=NULL WHERE id=?").run(entryId, job.id);
        db.prepare("INSERT INTO analysis_outbox (batch_id, entry_id, state, next_run) VALUES (?, ?, 'pending', ?)").run(job.id, entryId, clock());
        return entryId;
      });
    },
    reportContext(entryId) {
      return unpack(db.prepare("SELECT * FROM analysis_batches WHERE entry_id=?").get(entryId))?.snapshot ?? null;
    },
    cancellation: () => db.prepare("SELECT * FROM analysis_cancellations WHERE attempts<3 LIMIT 1").get(),
    cancelled(responseId, success) {
      if (success) db.prepare("DELETE FROM analysis_cancellations WHERE response_id=?").run(responseId);
      else db.prepare("UPDATE analysis_cancellations SET attempts=attempts+1 WHERE response_id=?").run(responseId);
    },
    notification: () => db.prepare("SELECT * FROM analysis_outbox WHERE state='pending' AND next_run<=? ORDER BY next_run LIMIT 1").get(clock()),
    notificationExists: note => !!db.prepare("SELECT id FROM entries WHERE id=?").get(note.entry_id),
    notified(note, success, message = null) {
      const attempts = note.attempts + 1;
      db.prepare("UPDATE analysis_outbox SET state=?, attempts=?, next_run=?, error=? WHERE batch_id=?")
        .run(success ? "sent" : attempts >= 6 ? "failed" : "pending", attempts, clock() + Math.min(attempts * 60000, 3600000), message, note.batch_id);
    },
    retry(id) {
      const job = byId.get(id);
      if (!job) return false;
      if (job.state === "failed") {
        db.prepare("UPDATE analysis_batches SET state=?, attempts=0, poll_errors=0, request_started=?, next_run=?, error=NULL WHERE id=?")
          .run(job.response_id ? "generating" : "waiting", job.response_id ? clock() : null, clock(), id);
        return true;
      }
      return !!db.prepare("UPDATE analysis_outbox SET state='pending', attempts=0, next_run=?, error=NULL WHERE batch_id=? AND state='failed'").run(clock(), id).changes;
    },
    status() {
      const pending = db.prepare("SELECT id, state, due, last_activity AS lastActivity, error FROM analysis_batches WHERE state IN ('waiting', 'generating', 'failed') ORDER BY created DESC LIMIT 1").get() ?? null;
      const latest = db.prepare("SELECT b.id, b.entry_id AS entryId FROM analysis_batches b JOIN entries e ON b.entry_id=e.id WHERE b.state='ready' ORDER BY e.created DESC LIMIT 1").get() ?? null;
      const notification = db.prepare("SELECT batch_id AS id, state, error FROM analysis_outbox WHERE state IN ('pending', 'failed') ORDER BY next_run LIMIT 1").get() ?? null;
      return { pending, latest, notification };
    }
  };
}

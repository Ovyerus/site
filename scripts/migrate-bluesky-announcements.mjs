import { access } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";

const databasePath = process.argv[2] ?? "data/emdash.db";
await access(databasePath);
const database = new DatabaseSync(databasePath);
database.exec("PRAGMA busy_timeout = 5000");

const MIGRATION_NAME = "weeknote-subtitle-bluesky-teaser-v1";
const SUBTITLE_LABEL = "Subtitle / Bluesky teaser";
const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

let transactionOpen = false;
try {
  database.exec("BEGIN IMMEDIATE");
  transactionOpen = true;

  database.exec(`
    CREATE TABLE IF NOT EXISTS site_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  const alreadyApplied = database
    .prepare("SELECT 1 FROM site_migrations WHERE name = ?")
    .get(MIGRATION_NAME);
  if (alreadyApplied) {
    database.exec("COMMIT");
    transactionOpen = false;
    console.log("Weeknote subtitle/Bluesky teaser merge already applied.");
  } else {
    const collection = database
      .prepare("SELECT id FROM _emdash_collections WHERE slug = 'weeknotes'")
      .get();
    if (!collection) throw new Error("Weeknotes collection not found");

    const subtitleField = database
      .prepare(
        "SELECT id FROM _emdash_fields WHERE collection_id = ? AND slug = 'subtitle'",
      )
      .get(collection.id);
    if (!subtitleField) throw new Error("Weeknotes subtitle field not found");
    database
      .prepare("UPDATE _emdash_fields SET label = ? WHERE id = ?")
      .run(SUBTITLE_LABEL, subtitleField.id);
    database
      .prepare(
        "DELETE FROM _emdash_fields WHERE collection_id = ? AND slug = 'bluesky_announcement'",
      )
      .run(collection.id);

    const weeknoteColumns = database
      .prepare("PRAGMA table_info(ec_weeknotes)")
      .all();
    if (weeknoteColumns.length === 0)
      throw new Error("Weeknotes content table not found");
    if (!weeknoteColumns.some((column) => column.name === "subtitle")) {
      throw new Error("Weeknotes subtitle column not found");
    }
    const legacyColumn = weeknoteColumns.find(
      (column) => column.name === "bluesky_announcement",
    );
    if (legacyColumn && legacyColumn.type.toUpperCase() !== "TEXT") {
      throw new Error("Weeknotes bluesky_announcement column must be TEXT");
    }
    const hasLegacyColumn = Boolean(legacyColumn);

    // Match the durable store schema so legacy subtitle-only entries can be
    // marked skipped before the first announcement reconciliation runs.
    database.exec(`
      CREATE TABLE IF NOT EXISTS bluesky_announcement_jobs (
        entry_id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        text TEXT NOT NULL,
        description TEXT,
        rkey TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'leased', 'retry', 'posted', 'completed', 'skipped', 'cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        lease_until INTEGER,
        lease_token TEXT,
        uri TEXT,
        cid TEXT,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bluesky_announcement_due
        ON bluesky_announcement_jobs (state, next_attempt_at, lease_until, created_at);
    `);

    const getRevision = database.prepare(
      "SELECT * FROM revisions WHERE id = ?",
    );
    const insertRevision = database.prepare(
      "INSERT INTO revisions (id, collection, entry_id, data, author_id) VALUES (?, 'weeknotes', ?, ?, ?)",
    );

    function mergeRevision(revisionId, entryId) {
      const revision = getRevision.get(revisionId);
      if (
        !revision ||
        revision.collection !== "weeknotes" ||
        revision.entry_id !== entryId
      ) {
        throw new Error(
          `Missing weeknote revision ${revisionId} for ${entryId}`,
        );
      }
      let data;
      try {
        data = JSON.parse(revision.data);
      } catch {
        throw new Error(`Invalid weeknote revision ${revisionId}`);
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error(`Invalid weeknote revision ${revisionId}`);
      }
      const rawAnnouncement = data.bluesky_announcement;
      if (
        rawAnnouncement !== undefined &&
        rawAnnouncement !== null &&
        typeof rawAnnouncement !== "string"
      ) {
        throw new Error(
          `Invalid bluesky_announcement in revision ${revisionId}`,
        );
      }
      const announcement =
        typeof rawAnnouncement === "string" ? rawAnnouncement.trim() : "";
      const existingSubtitle =
        typeof data.subtitle === "string" ? data.subtitle : null;
      if (!announcement) {
        return {
          id: revisionId,
          subtitle: existingSubtitle,
          hadAnnouncement: false,
        };
      }
      const next = { ...data, subtitle: announcement };
      delete next.bluesky_announcement;
      const id = randomUUID();
      insertRevision.run(
        id,
        entryId,
        JSON.stringify(next),
        revision.author_id ?? null,
      );
      return { id, subtitle: announcement, hadAnnouncement: true };
    }

    function allocateRkey(entryId) {
      const timestamp = BigInt(Date.now()) * 1000n;
      const digest = createHash("sha256").update(entryId).digest();
      const initialClock = digest.readUInt16BE(0) & 1023;
      for (let offset = 0; offset < 1024; offset += 1) {
        let remaining =
          (timestamp << 10n) | BigInt((initialClock + offset) & 1023);
        let encoded = "";
        for (let index = 0; index < 13; index += 1) {
          encoded = TID_ALPHABET[Number(remaining & 31n)] + encoded;
          remaining >>= 5n;
        }
        const collision = database
          .prepare("SELECT 1 FROM bluesky_announcement_jobs WHERE rkey = ?")
          .get(encoded);
        if (!collision) return encoded;
      }
      throw new Error("Could not allocate a Bluesky record key");
    }

    const legacySelect = hasLegacyColumn
      ? ", bluesky_announcement"
      : ", NULL AS bluesky_announcement";
    const entries = database
      .prepare(
        `SELECT id, slug, status, deleted_at, live_revision_id, draft_revision_id,
                subtitle, description${legacySelect}
         FROM ec_weeknotes`,
      )
      .all();
    const existingJobs = new Set(
      database
        .prepare("SELECT entry_id FROM bluesky_announcement_jobs")
        .all()
        .map((row) => row.entry_id),
    );
    const updateEntry = database.prepare(
      `UPDATE ec_weeknotes
       SET subtitle = ?, live_revision_id = ?, draft_revision_id = ?, version = version + 1
       WHERE id = ?`,
    );
    const insertSkipped = database.prepare(
      `INSERT INTO bluesky_announcement_jobs
         (entry_id, slug, text, description, rkey, created_at, state)
       VALUES (?, ?, ?, ?, ?, ?, 'skipped')`,
    );

    let changed = 0;
    let merged = 0;
    let skipped = 0;
    for (const entry of entries) {
      const live = entry.live_revision_id
        ? mergeRevision(entry.live_revision_id, entry.id)
        : null;
      const draft = entry.draft_revision_id
        ? mergeRevision(entry.draft_revision_id, entry.id)
        : null;
      const legacyRow =
        typeof entry.bluesky_announcement === "string"
          ? entry.bluesky_announcement.trim()
          : "";
      let subtitle;
      if (entry.live_revision_id) {
        subtitle =
          legacyRow ||
          live.subtitle ||
          (typeof entry.subtitle === "string" ? entry.subtitle : null);
      } else if (entry.draft_revision_id) {
        subtitle =
          legacyRow ||
          draft.subtitle ||
          (typeof entry.subtitle === "string" ? entry.subtitle : null);
      } else {
        subtitle =
          legacyRow ||
          (typeof entry.subtitle === "string" ? entry.subtitle : null);
      }
      if (live?.hadAnnouncement || draft?.hadAnnouncement) merged += 1;

      const liveChanged = live ? live.id !== entry.live_revision_id : false;
      const draftChanged = draft ? draft.id !== entry.draft_revision_id : false;
      const subtitleChanged = (subtitle ?? null) !== (entry.subtitle ?? null);
      const legacyChanged =
        hasLegacyColumn && entry.bluesky_announcement !== null;
      if (liveChanged || draftChanged || subtitleChanged || legacyChanged) {
        updateEntry.run(
          subtitle ?? null,
          live?.id ?? entry.live_revision_id,
          draft?.id ?? entry.draft_revision_id,
          entry.id,
        );
        changed += 1;
      }

      const hadLegacyTeaser =
        Boolean(legacyRow) || Boolean(live?.hadAnnouncement);
      if (
        entry.status === "published" &&
        entry.deleted_at === null &&
        typeof subtitle === "string" &&
        subtitle.trim() &&
        !hadLegacyTeaser &&
        !existingJobs.has(entry.id)
      ) {
        insertSkipped.run(
          entry.id,
          entry.slug,
          subtitle,
          typeof entry.description === "string" ? entry.description : null,
          allocateRkey(entry.id),
          new Date().toISOString(),
        );
        existingJobs.add(entry.id);
        skipped += 1;
      }
    }

    if (hasLegacyColumn) {
      database.exec(
        "UPDATE ec_weeknotes SET bluesky_announcement = NULL WHERE bluesky_announcement IS NOT NULL",
      );
    }
    database
      .prepare("INSERT INTO site_migrations (name, applied_at) VALUES (?, ?)")
      .run(MIGRATION_NAME, new Date().toISOString());
    database.exec("COMMIT");
    transactionOpen = false;
    console.log(
      `Merged weeknote subtitle/Bluesky teaser: ${merged} entries migrated, ${changed} rows updated, ${skipped} existing subtitle-only entries marked skipped.`,
    );
  }
} catch (error) {
  if (transactionOpen) database.exec("ROLLBACK");
  throw error;
} finally {
  database.close();
}

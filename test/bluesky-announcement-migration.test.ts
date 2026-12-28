import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

let directory: string;
let database: DatabaseSync;
let path: string;

const fieldsSchema = `
  CREATE TABLE _emdash_fields (
    id TEXT PRIMARY KEY, collection_id TEXT, slug TEXT, label TEXT, type TEXT,
    column_type TEXT, required INTEGER, "unique" INTEGER, default_value TEXT,
    validation TEXT, widget TEXT, options TEXT, sort_order INTEGER,
    created_at TEXT, searchable INTEGER, translatable INTEGER, indexed INTEGER
  );
`;

function createFields(withAnnouncement: boolean) {
  database.exec(`
    CREATE TABLE _emdash_collections (id TEXT PRIMARY KEY, slug TEXT);
    INSERT INTO _emdash_collections VALUES ('weeknotes-collection', 'weeknotes');
  `);
  database.exec(fieldsSchema);
  database
    .prepare(
      `INSERT INTO _emdash_fields VALUES
       ('title-field', 'weeknotes-collection', 'title', 'ISO week', 'string', 'TEXT', 1, 0, NULL, NULL, NULL, NULL, 0, '2026-01-01T00:00:00.000Z', 0, 1, 0),
       ('subtitle-field', 'weeknotes-collection', 'subtitle', 'Subtitle', 'string', 'TEXT', 0, 0, NULL, NULL, NULL, NULL, 1, '2026-01-01T00:00:00.000Z', 0, 1, 0)`,
    )
    .run();
  if (withAnnouncement) {
    database
      .prepare(
        `INSERT INTO _emdash_fields VALUES
         ('announcement-field', 'weeknotes-collection', 'bluesky_announcement', 'Bluesky announcement (plain-text teaser)', 'text', 'TEXT', 0, 0, NULL, NULL, NULL, NULL, 2, '2026-01-01T00:00:00.000Z', 0, 1, 0)`,
      )
      .run();
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "bluesky-announcement-migration-"));
  path = join(directory, "emdash.db");
  database = new DatabaseSync(path);
});

afterEach(() => {
  database.close();
  rmSync(directory, { recursive: true });
});

describe("weeknote subtitle/Bluesky teaser migration", () => {
  test("merges legacy teasers into subtitle and protects existing subtitles from retroactive announcements", () => {
    createFields(true);
    database.exec(`
      CREATE TABLE ec_weeknotes (
        id TEXT PRIMARY KEY, slug TEXT, status TEXT, deleted_at TEXT,
        live_revision_id TEXT, draft_revision_id TEXT, subtitle TEXT,
        description TEXT, bluesky_announcement TEXT, version INTEGER
      );
      CREATE TABLE revisions (
        id TEXT PRIMARY KEY, collection TEXT, entry_id TEXT, data TEXT,
        author_id TEXT, created_at TEXT
      );
    `);
    const insertRevision = database.prepare(
      "INSERT INTO revisions VALUES (?, 'weeknotes', ?, ?, NULL, '2026-01-01T00:00:00.000Z')",
    );
    insertRevision.run(
      "rev-old-subtitle",
      "entry-subtitle",
      JSON.stringify({
        title: "2024-w01",
        subtitle: "Existing subtitle",
        body: "Body",
      }),
    );
    insertRevision.run(
      "rev-legacy-teaser",
      "entry-teaser",
      JSON.stringify({
        title: "2026-w10",
        bluesky_announcement: "Fresh teaser",
        body: "Body",
      }),
    );
    insertRevision.run(
      "rev-draft-teaser",
      "entry-draft",
      JSON.stringify({
        title: "2026-w11",
        subtitle: "Old draft label",
        bluesky_announcement: "Draft teaser",
        body: "Body",
      }),
    );
    insertRevision.run(
      "rev-both",
      "entry-both",
      JSON.stringify({
        title: "2026-w12",
        subtitle: "Old subtitle",
        bluesky_announcement: "Teaser wins",
        body: "Body",
      }),
    );
    const insertEntry = database.prepare(
      `INSERT INTO ec_weeknotes VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, 7)`,
    );
    insertEntry.run(
      "entry-subtitle",
      "2024-w01",
      "published",
      "rev-old-subtitle",
      null,
      "Existing subtitle",
      null,
      null,
    );
    insertEntry.run(
      "entry-teaser",
      "2026-w10",
      "published",
      "rev-legacy-teaser",
      null,
      null,
      "A description",
      "Fresh teaser",
    );
    insertEntry.run(
      "entry-draft",
      "2026-w11",
      "draft",
      null,
      "rev-draft-teaser",
      "Old draft label",
      null,
      "Draft teaser",
    );
    insertEntry.run(
      "entry-both",
      "2026-w12",
      "published",
      "rev-both",
      null,
      "Old subtitle",
      null,
      "Teaser wins",
    );

    execFileSync(process.execPath, [
      "scripts/migrate-bluesky-announcements.mjs",
      path,
    ]);

    expect(
      database
        .prepare(
          "SELECT slug FROM _emdash_fields WHERE collection_id = 'weeknotes-collection' ORDER BY sort_order",
        )
        .all()
        .map((row) => row.slug),
    ).toEqual(["title", "subtitle"]);
    expect(
      database
        .prepare("SELECT label FROM _emdash_fields WHERE id = 'subtitle-field'")
        .get().label,
    ).toBe("Subtitle / Bluesky teaser");

    const oldSubtitle = database
      .prepare(
        "SELECT subtitle, bluesky_announcement, live_revision_id, version FROM ec_weeknotes WHERE id = 'entry-subtitle'",
      )
      .get();
    expect(oldSubtitle).toMatchObject({
      subtitle: "Existing subtitle",
      bluesky_announcement: null,
      live_revision_id: "rev-old-subtitle",
      version: 7,
    });

    const teaserEntry = database
      .prepare(
        "SELECT subtitle, bluesky_announcement, live_revision_id, version FROM ec_weeknotes WHERE id = 'entry-teaser'",
      )
      .get();
    expect(teaserEntry).toMatchObject({
      subtitle: "Fresh teaser",
      bluesky_announcement: null,
      version: 8,
    });
    expect(teaserEntry.live_revision_id).not.toBe("rev-legacy-teaser");
    expect(
      JSON.parse(
        database
          .prepare("SELECT data FROM revisions WHERE id = ?")
          .get(teaserEntry.live_revision_id).data,
      ),
    ).toMatchObject({ subtitle: "Fresh teaser" });
    expect(
      JSON.parse(
        database
          .prepare("SELECT data FROM revisions WHERE id = ?")
          .get(teaserEntry.live_revision_id).data,
      ),
    ).not.toHaveProperty("bluesky_announcement");

    const draftEntry = database
      .prepare(
        "SELECT subtitle, bluesky_announcement, draft_revision_id, version FROM ec_weeknotes WHERE id = 'entry-draft'",
      )
      .get();
    expect(draftEntry).toMatchObject({
      subtitle: "Draft teaser",
      bluesky_announcement: null,
      version: 8,
    });
    expect(draftEntry.draft_revision_id).not.toBe("rev-draft-teaser");

    const bothEntry = database
      .prepare(
        "SELECT subtitle, bluesky_announcement FROM ec_weeknotes WHERE id = 'entry-both'",
      )
      .get();
    expect(bothEntry).toEqual({
      subtitle: "Teaser wins",
      bluesky_announcement: null,
    });

    const jobs = database
      .prepare(
        "SELECT entry_id, state FROM bluesky_announcement_jobs ORDER BY entry_id",
      )
      .all();
    expect(jobs).toEqual([{ entry_id: "entry-subtitle", state: "skipped" }]);

    // A second run is a no-op; a newly published subtitle entry is not retroactively skipped.
    insertRevision.run(
      "rev-new",
      "entry-new",
      JSON.stringify({
        title: "2026-w13",
        subtitle: "New teaser",
        body: "Body",
      }),
    );
    insertEntry.run(
      "entry-new",
      "2026-w13",
      "published",
      "rev-new",
      null,
      "New teaser",
      null,
      null,
    );
    execFileSync(process.execPath, [
      "scripts/migrate-bluesky-announcements.mjs",
      path,
    ]);
    expect(
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM bluesky_announcement_jobs WHERE entry_id = 'entry-new'",
        )
        .get().count,
    ).toBe(0);
  });

  test("works on a fresh schema without the legacy announcement column", () => {
    createFields(false);
    database.exec(`
      CREATE TABLE ec_weeknotes (
        id TEXT PRIMARY KEY, slug TEXT, status TEXT, deleted_at TEXT,
        live_revision_id TEXT, draft_revision_id TEXT, subtitle TEXT,
        description TEXT, version INTEGER
      );
      CREATE TABLE revisions (
        id TEXT PRIMARY KEY, collection TEXT, entry_id TEXT, data TEXT,
        author_id TEXT, created_at TEXT
      );
      INSERT INTO revisions VALUES (
        'rev-1', 'weeknotes', 'entry-1',
        '{"title":"2024-w01","subtitle":"Archive subtitle","body":"Body"}',
        NULL, '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO ec_weeknotes VALUES (
        'entry-1', '2024-w01', 'published', NULL,
        'rev-1', NULL, 'Archive subtitle', NULL, 3
      );
    `);

    execFileSync(process.execPath, [
      "scripts/migrate-bluesky-announcements.mjs",
      path,
    ]);

    expect(
      database
        .prepare(
          "SELECT state FROM bluesky_announcement_jobs WHERE entry_id = 'entry-1'",
        )
        .get().state,
    ).toBe("skipped");
    expect(
      database
        .prepare("SELECT label FROM _emdash_fields WHERE id = 'subtitle-field'")
        .get().label,
    ).toBe("Subtitle / Bluesky teaser");
  });
});

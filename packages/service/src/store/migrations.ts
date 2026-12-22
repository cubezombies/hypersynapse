import type { DatabaseSync } from 'node:sqlite';

/** MIGRATIONS[v] takes a vault from format v to v + 1. Format 0 is a file holding only `meta`. */
export const MIGRATIONS: ReadonlyArray<(db: DatabaseSync) => void> = [
  (db) => {
    db.exec(`
      CREATE TABLE memories (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        origin TEXT NOT NULL,
        trust TEXT NOT NULL,
        confidence REAL NOT NULL,
        priority INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        app_id TEXT NOT NULL,
        recall_count INTEGER NOT NULL DEFAULT 0,
        last_recalled_at TEXT,
        helpful_count INTEGER NOT NULL DEFAULT 0,
        unhelpful_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX memories_kind_status ON memories(kind, status);
      CREATE INDEX memories_updated ON memories(updated_at);

      CREATE VIRTUAL TABLE memories_fts USING fts5(title, body, tags, content='memories', content_rowid='seq');
      CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, title, body, tags) VALUES (new.seq, new.title, new.body, new.tags);
      END;
      CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, body, tags) VALUES ('delete', old.seq, old.title, old.body, old.tags);
      END;
      CREATE TRIGGER memories_au AFTER UPDATE OF title, body, tags ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, body, tags) VALUES ('delete', old.seq, old.title, old.body, old.tags);
        INSERT INTO memories_fts(rowid, title, body, tags) VALUES (new.seq, new.title, new.body, new.tags);
      END;

      CREATE TABLE revisions (
        id TEXT PRIMARY KEY,
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        changes_json TEXT NOT NULL,
        reason TEXT
      );
      CREATE INDEX revisions_memory ON revisions(memory_id, at);

      CREATE TABLE links (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        to_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(from_id, to_id, type)
      );
      CREATE INDEX links_to ON links(to_id, type);

      CREATE TABLE embeddings (
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector BLOB NOT NULL,
        PRIMARY KEY (memory_id, model_id)
      );
      CREATE INDEX embeddings_model ON embeddings(model_id);

      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        type TEXT NOT NULL,
        memory_id TEXT,
        data_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX events_at ON events(at);
      CREATE INDEX events_memory ON events(memory_id, at);
    `);
  },
  // Format 2: housekeeping. Settings the host or user changed, a record of each sweep, and when each
  // memory was last used (written, revised, recalled, given feedback, linked or imported).
  (db) => {
    db.exec(`
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('host', 'user'))
      );
      CREATE TABLE sweeps (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      ALTER TABLE memories ADD COLUMN last_used_at TEXT;
      -- Newest of edit, recall and link times; a time in the future (clock skew) counts as now.
      UPDATE memories SET last_used_at = min(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), max(updated_at, coalesce(last_recalled_at, ''),
        coalesce((SELECT max(l.created_at) FROM links l WHERE l.from_id = memories.id OR l.to_id = memories.id), '')));
      CREATE INDEX memories_retention ON memories(status, kind, last_used_at);
    `);
  },
  // Format 3: learning. The fields of an experience, how far each lesson has earned its place, and the
  // associations between memories that helped together (a < b; links stay the deliberate, typed kind).
  (db) => {
    db.exec(`
      CREATE TABLE experiences (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        situation TEXT NOT NULL,
        outcome TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE TABLE lesson_state (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        proven INTEGER NOT NULL DEFAULT 0,
        net INTEGER NOT NULL DEFAULT 0,
        unhelpful_streak INTEGER NOT NULL DEFAULT 0,
        reinforced_count INTEGER NOT NULL DEFAULT 0,
        reinforced_on TEXT,
        changed_at TEXT
      );
      INSERT INTO lesson_state(memory_id, net) SELECT id, helpful_count - unhelpful_count FROM memories WHERE kind = 'lesson';
      CREATE TABLE associations (
        a TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        b TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        strength REAL NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (a, b),
        CHECK (a < b)
      );
      CREATE INDEX links_from ON links(from_id, type);
      CREATE INDEX associations_a ON associations(a, strength DESC);
      CREATE INDEX associations_b ON associations(b, strength DESC);
    `);
  }
];

export const CURRENT_FORMAT = MIGRATIONS.length;

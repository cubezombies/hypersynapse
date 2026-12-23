import { memoryHash } from '../memory/hash.js';
import type { Db } from './sqlite.js';

/** MIGRATIONS[v] takes a vault from format v to v + 1. Format 0 is a file holding only `meta`. */
export const MIGRATIONS: ReadonlyArray<(db: Db) => void> = [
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
  },
  // 3 -> 4: reflection. What was asked and answered, and labels on what came of it.
  (db) => {
    db.exec(`
      CREATE TABLE reflections (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        finder TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('out', 'done', 'nothing', 'refused', 'released', 'expired', 'waiting', 'undone')),
        type TEXT,
        answer_json TEXT,
        reason TEXT,
        answered_at TEXT,
        session_ended INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX reflections_state ON reflections(state);
      CREATE INDEX reflections_fingerprint ON reflections(fingerprint);
      CREATE INDEX reflections_session ON reflections(session_id);
      CREATE TABLE reflection_members (
        reflection_id TEXT NOT NULL REFERENCES reflections(id) ON DELETE CASCADE,
        memory_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        PRIMARY KEY (reflection_id, memory_id)
      );
      CREATE INDEX reflection_members_memory ON reflection_members(memory_id);
      CREATE TABLE reflected_memories (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        reflection_id TEXT REFERENCES reflections(id) ON DELETE SET NULL,
        reason TEXT NOT NULL,
        made_at TEXT NOT NULL
      );
      CREATE INDEX reflected_memories_reflection ON reflected_memories(reflection_id);
      CREATE TABLE reflected_links (
        link_id TEXT PRIMARY KEY REFERENCES links(id) ON DELETE CASCADE,
        reflection_id TEXT REFERENCES reflections(id) ON DELETE SET NULL,
        reason TEXT NOT NULL,
        made_at TEXT NOT NULL,
        trial INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX reflected_links_reflection ON reflected_links(reflection_id);
      CREATE INDEX memories_most_used ON memories(status, recall_count);
    `);
  },
  // Format 5: self-repair. A fingerprint of each memory's text, whether the text is known to be damaged, and what each
  // repair did.
  (db) => {
    db.exec(`
      ALTER TABLE memories ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
      ALTER TABLE memories ADD COLUMN damaged INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE repairs (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        dismissed_at TEXT
      );
    `);
    fillHashes(db);
  },
  // Format 6: proof of learning. What each answer was given (ids only), the lessons a task had, which tasks a lesson is
  // about, and what is held back because of a memory the user marked wrong.
  (db) => {
    db.exec(`
      CREATE TABLE answers (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        items_json TEXT NOT NULL
      );
      CREATE INDEX answers_at ON answers(at);
      CREATE TABLE task_lessons (
        task_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        lesson_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, lesson_id)
      );
      CREATE INDEX task_lessons_lesson ON task_lessons(lesson_id);
      ALTER TABLE experiences ADD COLUMN recalls_known INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE task_matches (
        lesson_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        belongs INTEGER NOT NULL,
        by TEXT NOT NULL,
        at TEXT NOT NULL,
        PRIMARY KEY (lesson_id, task_id)
      );
      CREATE INDEX task_matches_task ON task_matches(task_id, lesson_id);
      CREATE TABLE wrong_marks (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        undo_json TEXT NOT NULL
      );
      CREATE TABLE held (
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        -- No reference: what was learned from something wrong waits for the user even when that is deleted.
        cause_id TEXT NOT NULL,
        at TEXT NOT NULL,
        state TEXT NOT NULL,
        PRIMARY KEY (memory_id, cause_id)
      );
      CREATE INDEX held_cause ON held(cause_id);
      ALTER TABLE lesson_state ADD COLUMN doubt_kept_at TEXT;
    `);
  }
];

/** Give every memory without a fingerprint one, from its text as it is now. */
export function fillHashes(db: Db): void {
  const next = db.prepare("SELECT seq, kind, title, body, tags FROM memories WHERE seq > ? AND content_hash = '' ORDER BY seq LIMIT 1000");
  const save = db.prepare('UPDATE memories SET content_hash = ? WHERE seq = ?');
  type Row = { seq: number; kind: string; title: string; body: string; tags: string };
  for (let rows = next.all(-1) as Row[]; rows.length; rows = next.all(rows.at(-1)!.seq) as Row[]) {
    for (const r of rows) save.run(memoryHash(r), r.seq);
  }
}

export const CURRENT_FORMAT = MIGRATIONS.length;

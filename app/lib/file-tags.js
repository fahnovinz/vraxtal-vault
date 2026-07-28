'use strict';

/**
 * CODE-01: relational file_tags table (indexed) + sync helpers
 */

function migrateFileTags(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_tags (
      file_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY (file_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_file_tags_tag ON file_tags(tag);
    CREATE INDEX IF NOT EXISTS idx_file_tags_file ON file_tags(file_id);
  `);

  // One-time backfill when empty but files have tags_json
  try {
    const n = db.prepare('SELECT COUNT(*) AS c FROM file_tags').get().c;
    if (n > 0) return { backfilled: 0 };
    const rows = db
      .prepare(
        `SELECT id, IFNULL(tags_json,'[]') AS tags_json FROM files WHERE deleted_at IS NULL`
      )
      .all();
    const ins = db.prepare(
      `INSERT OR IGNORE INTO file_tags(file_id, tag) VALUES (?, ?)`
    );
    let count = 0;
    const tx = db.transaction((list) => {
      for (const r of list) {
        let tags = [];
        try {
          tags = JSON.parse(r.tags_json || '[]');
        } catch {
          tags = [];
        }
        if (!Array.isArray(tags)) continue;
        for (const raw of tags) {
          const t = String(raw || '')
            .trim()
            .toLowerCase()
            .slice(0, 64);
          if (!t) continue;
          ins.run(r.id, t);
          count += 1;
        }
      }
    });
    tx(rows);
    if (count) console.log(`file_tags backfill: ${count} row(s)`);
    return { backfilled: count };
  } catch (err) {
    console.warn('file_tags migrate:', err.message);
    return { backfilled: 0, error: err.message };
  }
}

function replaceFileTags(db, fileId, tags) {
  const del = db.prepare('DELETE FROM file_tags WHERE file_id = ?');
  const ins = db.prepare('INSERT OR IGNORE INTO file_tags(file_id, tag) VALUES (?, ?)');
  const list = Array.isArray(tags) ? tags : [];
  const tx = db.transaction(() => {
    del.run(fileId);
    for (const raw of list) {
      const t = String(raw || '')
        .trim()
        .toLowerCase()
        .slice(0, 64);
      if (t) ins.run(fileId, t);
    }
  });
  tx();
}

function deleteFileTags(db, fileId) {
  try {
    db.prepare('DELETE FROM file_tags WHERE file_id = ?').run(fileId);
  } catch (err) {
    console.warn('delete file_tags:', err.message);
  }
}

function listTagCounts(db) {
  return db
    .prepare(
      `SELECT t.tag AS tag, COUNT(*) AS count
       FROM file_tags t
       INNER JOIN files f ON f.id = t.file_id
       WHERE f.deleted_at IS NULL
       GROUP BY t.tag
       ORDER BY count DESC, tag ASC
       LIMIT 200`
    )
    .all()
    .map((r) => ({ tag: r.tag, count: r.count }));
}

module.exports = {
  migrateFileTags,
  replaceFileTags,
  deleteFileTags,
  listTagCounts,
};

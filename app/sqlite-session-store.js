'use strict';

const session = require('express-session');

/**
 * Persistent express-session store (SEC-02).
 * Survives restarts; used with better-sqlite3.
 */
class SqliteSessionStore extends session.Store {
  constructor(options = {}) {
    super(options);
    this.db = options.db;
    this.username = options.username || 'owner';
    this.ttlMs = options.ttlMs || 24 * 60 * 60 * 1000;
    this.touchIntervalMs = Math.max(
      1000,
      Number(options.touchIntervalMs || Math.min(30000, Math.floor(this.ttlMs / 4)))
    );
    this._lastTouch = new Map();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        sid TEXT PRIMARY KEY,
        sess TEXT NOT NULL,
        expired INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_expired ON sessions(expired);
    `);
    this._get = this.db.prepare('SELECT sess, expired FROM sessions WHERE sid = ?');
    this._insert = this.db.prepare('INSERT INTO sessions (sid, sess, expired) VALUES (?, ?, ?)');
    this._update = this.db.prepare('UPDATE sessions SET sess = ?, expired = ? WHERE sid = ? AND expired > ?');
    this._destroy = this.db.prepare('DELETE FROM sessions WHERE sid = ?');
    this._touch = this.db.prepare('UPDATE sessions SET expired = ? WHERE sid = ? AND expired > ?');
    this._clear = this.db.prepare('DELETE FROM sessions');
    this._cleanup = this.db.prepare('DELETE FROM sessions WHERE expired <= ?');
    this._activeRows = this.db.prepare('SELECT sess, expired FROM sessions WHERE expired > ?');
    this._timer = setInterval(() => {
      try {
        this._cleanup.run(Date.now());
        const staleBefore = Date.now() - this.ttlMs;
        for (const [sid, touchedAt] of this._lastTouch) {
          if (touchedAt < staleBefore) this._lastTouch.delete(sid);
        }
      } catch {
        /* ignore */
      }
    }, 15 * 60 * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  get(sid, cb) {
    try {
      const row = this._get.get(sid);
      if (!row) return cb(null, null);
      if (row.expired <= Date.now()) {
        this._destroy.run(sid);
        return cb(null, null);
      }
      return cb(null, { ...JSON.parse(row.sess), persistedVaultSession: true });
    } catch (err) {
      return cb(err);
    }
  }

  set(sid, sess, cb) {
    try {
      const maxAge =
        sess.cookie && sess.cookie.maxAge != null ? sess.cookie.maxAge : this.ttlMs;
      const now = Date.now();
      const expired = now + (Number(maxAge) || this.ttlMs);
      const { persistedVaultSession, ...data } = sess;
      const json = JSON.stringify(data);
      if (persistedVaultSession) {
        if (!this._update.run(json, expired, sid, now).changes) {
          throw new Error('Session expired or revoked before save');
        }
      } else {
        this._insert.run(sid, json, expired);
        sess.persistedVaultSession = true;
      }
      this._lastTouch.set(sid, now);
      if (cb) cb(null);
    } catch (err) {
      if (cb) cb(err);
    }
  }

  destroy(sid, cb) {
    try {
      this._destroy.run(sid);
      this._lastTouch.delete(sid);
      if (cb) cb(null);
    } catch (err) {
      if (cb) cb(err);
    }
  }

  touch(sid, sess, cb) {
    try {
      const now = Date.now();
      const lastTouch = this._lastTouch.get(sid) || 0;
      if (now - lastTouch < this.touchIntervalMs) {
        if (cb) cb(null);
        return;
      }
      const maxAge =
        sess.cookie && sess.cookie.maxAge != null ? sess.cookie.maxAge : this.ttlMs;
      const expired = now + (Number(maxAge) || this.ttlMs);
      if (this._touch.run(expired, sid, now).changes) this._lastTouch.set(sid, now);
      if (cb) cb(null);
    } catch (err) {
      if (cb) cb(err);
    }
  }

  clear(cb) {
    try {
      this._clear.run();
      this._lastTouch.clear();
      if (cb) cb(null);
    } catch (err) {
      if (cb) cb(err);
    }
  }

  /** Active (non-expired) session count - used to keep vault key unlocked while other tabs live. */
  length(cb) {
    try {
      if (!this._countActive) {
        this._countActive = this.db.prepare(
          'SELECT COUNT(*) AS n FROM sessions WHERE expired > ?'
        );
      }
      const row = this._countActive.get(Date.now());
      if (cb) cb(null, Number(row?.n || 0));
    } catch (err) {
      if (cb) cb(err);
    }
  }

  /** Count authenticated, non-expired sessions bound to one in-memory key generation. */
  countActiveForGeneration(generation, absoluteMs, cb) {
    try {
      if (!generation) {
        if (cb) cb(null, 0);
        return;
      }
      const now = Date.now();
      const maxAge = Number(absoluteMs) || 0;
      let count = 0;
      for (const row of this._activeRows.all(now)) {
        let sess;
        try {
          sess = JSON.parse(row.sess);
        } catch {
          continue;
        }
        const authAt = Number(sess && sess.authAt);
        if (!sess || sess.user !== this.username || sess.keyGeneration !== generation) continue;
        if (!Number.isFinite(authAt) || authAt <= 0) continue;
        if (maxAge > 0 && now - authAt > maxAge) continue;
        count += 1;
      }
      if (cb) cb(null, count);
    } catch (err) {
      if (cb) cb(err);
    }
  }

  /**
   * Revoke every session except the current one (logout other devices / tabs).
   * Returns number of deleted rows via callback (err, revokedCount).
   */
  destroyOthers(keepSid, cb) {
    try {
      if (!keepSid) {
        if (cb) cb(new Error('keepSid required'));
        return;
      }
      // Drop expired first so count is meaningful
      try {
        this._cleanup.run(Date.now());
      } catch {
        /* ignore */
      }
      if (!this._destroyOthers) {
        this._destroyOthers = this.db.prepare('DELETE FROM sessions WHERE sid != ?');
      }
      const info = this._destroyOthers.run(String(keepSid));
      for (const sid of this._lastTouch.keys()) {
        if (sid !== String(keepSid)) this._lastTouch.delete(sid);
      }
      if (cb) cb(null, Number(info?.changes || 0));
    } catch (err) {
      if (cb) cb(err);
    }
  }

  close() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._lastTouch.clear();
  }
}

module.exports = SqliteSessionStore;

import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeDatabase } from './database';
import {
  ENGRAM_ROOT_FOLDER_ID,
  isEngramFolderId,
  isEngramNoteId,
  resolveEngramSyncUserId,
  syncEngramForUser,
} from './engramSync';

const dbs: Database.Database[] = [];
const tempDirs: string[] = [];

function createAppDb(): Database.Database {
  const db = new Database(':memory:');
  dbs.push(db);
  initializeDatabase(db);
  return db;
}

function createEngramDbFile(): { db: Database.Database; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'engram-sync-test-'));
  tempDirs.push(dir);
  const path = join(dir, 'engram.db');
  const db = new Database(path);
  dbs.push(db);
  db.exec(`
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      type TEXT NOT NULL,
      project TEXT,
      scope TEXT NOT NULL DEFAULT 'project',
      topic_key TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      deleted_at TEXT
    );
  `);
  return { db, path };
}

afterEach(() => {
  vi.doUnmock('./database');
  while (dbs.length > 0) dbs.pop()?.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('syncEngramForUser', () => {
  it('syncs all active observations into Engram folders without touching user notes', () => {
    const appDb = createAppDb();
    appDb
      .prepare('INSERT INTO folders (id, userId, name, parentFolderId, dateCreated, dateModified, sortOrder) VALUES (?, ?, ?, NULL, 1, 1, 0)')
      .run('user-folder-1', 'u1', 'Personal Notes');
    appDb
      .prepare('INSERT INTO notes (id, userId, title, content, dateModified, isPinned, isShared, folderId, version) VALUES (?, ?, ?, ?, 1, 0, 0, ?, 1)')
      .run('user-note-1', 'u1', 'Handwritten', 'My own note', 'user-folder-1');

    const { db: engramDb, path: engramDbPath } = createEngramDbFile();
    engramDb
      .prepare(
        `INSERT INTO observations (id, title, content, type, project, scope, topic_key, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(1, 'Build Pipeline', '**What**: Runs daily.', 'architecture', 'demo-app', 'project', 'ci/pipeline', '2026-11-01 10:00:00', '2026-11-02 12:00:00', null);
    engramDb
      .prepare(
        `INSERT INTO observations (id, title, content, type, project, scope, topic_key, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(2, 'Preference', 'Prefer short replies.', 'preference', 'personal', 'personal', null, '2026-11-01 10:00:00', '2026-11-01 10:00:00', null);
    engramDb
      .prepare(
        `INSERT INTO observations (id, title, content, type, project, scope, topic_key, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(3, 'Soft Deleted', 'Should not sync', 'bugfix', 'demo-app', 'project', null, '2026-11-01 10:00:00', '2026-11-01 10:00:00', '2026-11-03 00:00:00');

    const first = syncEngramForUser({ appDb, userId: 'u1', engramDbPath });
    expect(first).toMatchObject({
      skipped: false,
      totalObservations: 2,
      inserted: 2,
      updated: 0,
      deleted: 0,
      unchanged: 0,
      foldersUpserted: 3, // root + demo-app + personal
      changed: true,
    });

    const notes = appDb.prepare('SELECT id, title, content, folderId FROM notes WHERE userId = ? ORDER BY id').all('u1') as Array<{
      id: string;
      title: string;
      content: string;
      folderId: string | null;
    }>;
    expect(notes.map((n) => n.id)).toEqual(['engram:obs:1', 'engram:obs:2', 'user-note-1']);
    expect(notes[0].content).toContain('project: demo-app');
    expect(notes[0].content).toContain('topic: ci/pipeline');
    expect(notes[0].content).toContain('**What**: Runs daily.');
    expect(notes[2].content).toBe('My own note');

    const folders = appDb.prepare('SELECT id, name, parentFolderId FROM folders WHERE userId = ? ORDER BY id').all('u1') as Array<{
      id: string;
      name: string;
      parentFolderId: string | null;
    }>;
    expect(folders.map((f) => f.id)).toEqual([
      'engram:folder:project:demo-app',
      'engram:folder:project:personal',
      ENGRAM_ROOT_FOLDER_ID,
      'user-folder-1',
    ]);

    // Second run with no changes is idempotent
    const second = syncEngramForUser({ appDb, userId: 'u1', engramDbPath });
    expect(second).toMatchObject({
      skipped: false,
      inserted: 0,
      updated: 0,
      deleted: 0,
      unchanged: 2,
      foldersUpserted: 0,
      foldersDeleted: 0,
      changed: false,
    });
  });

  it('incrementally updates edited observations and removes soft-deleted ones + empty folders', () => {
    const appDb = createAppDb();
    const { db: engramDb, path: engramDbPath } = createEngramDbFile();
    engramDb
      .prepare(
        `INSERT INTO observations (id, title, content, type, project, scope, created_at, updated_at)
         VALUES (1, 'Note A', 'v1', 'discovery', 'proj-a', 'project', '2026-11-01 10:00:00', '2026-11-01 10:00:00')`
      )
      .run();
    engramDb
      .prepare(
        `INSERT INTO observations (id, title, content, type, project, scope, created_at, updated_at)
         VALUES (2, 'Note B', 'v1', 'discovery', 'proj-b', 'project', '2026-11-01 10:00:00', '2026-11-01 10:00:00')`
      )
      .run();

    syncEngramForUser({ appDb, userId: 'u1', engramDbPath });

    // Update obs 1 and soft-delete obs 2
    engramDb
      .prepare(`UPDATE observations SET content = 'v2', updated_at = '2026-11-05 10:00:00' WHERE id = 1`)
      .run();
    engramDb
      .prepare(`UPDATE observations SET deleted_at = '2026-11-05 11:00:00' WHERE id = 2`)
      .run();

    const res = syncEngramForUser({ appDb, userId: 'u1', engramDbPath });
    expect(res).toMatchObject({
      inserted: 0,
      updated: 1,
      deleted: 1,
      unchanged: 0,
      foldersDeleted: 1,
      changed: true,
    });

    const noteIds = (appDb.prepare('SELECT id FROM notes WHERE userId = ?').all('u1') as Array<{ id: string }>).map(
      (r) => r.id
    );
    expect(noteIds).toEqual(['engram:obs:1']);
    const folderIds = (appDb.prepare('SELECT id FROM folders WHERE userId = ? ORDER BY id').all('u1') as Array<{ id: string }>).map(
      (r) => r.id
    );
    expect(folderIds).toEqual(['engram:folder:project:proj-a', ENGRAM_ROOT_FOLDER_ID]);
  });

  it('skips cleanly when the Engram database file does not exist', () => {
    const appDb = createAppDb();
    const res = syncEngramForUser({
      appDb,
      userId: 'u1',
      engramDbPath: join(tmpdir(), `missing-engram-${Date.now()}.db`),
    });
    expect(res).toMatchObject({ skipped: true, reason: 'missing-db', changed: false });
  });
});

describe('resolveEngramSyncUserId', () => {
  it('auto-selects the sole user, skips ambiguous multi-user DBs, and honors explicit user config', () => {
    const appDb = createAppDb();
    expect(resolveEngramSyncUserId(appDb, undefined)).toBeNull();

    appDb.prepare('INSERT INTO users (id, username, passwordHash, createdAt) VALUES (?, ?, ?, 1)').run('u1', 'alice', 'hash');
    expect(resolveEngramSyncUserId(appDb, undefined)).toBe('u1');

    appDb.prepare('INSERT INTO users (id, username, passwordHash, createdAt) VALUES (?, ?, ?, 2)').run('u2', 'other', 'hash');
    expect(resolveEngramSyncUserId(appDb, undefined)).toBeNull();
    expect(resolveEngramSyncUserId(appDb, 'alice')).toBe('u1');
    expect(resolveEngramSyncUserId(appDb, 'u2')).toBe('u2');
  });
});

describe('sidebar API filtering for synced Engram items', () => {
  it('hides engram notes/folders from list GETs while allowing GET /api/notes?id=engram:obs:*', async () => {
    const appDb = createAppDb();
    appDb
      .prepare('INSERT INTO folders (id, userId, name, parentFolderId, dateCreated, dateModified, sortOrder) VALUES (?, ?, ?, NULL, 1, 1, 0)')
      .run('user-f1', 'u1', 'General');
    appDb
      .prepare('INSERT INTO folders (id, userId, name, parentFolderId, dateCreated, dateModified, sortOrder) VALUES (?, ?, ?, NULL, 1, 1, 0)')
      .run(ENGRAM_ROOT_FOLDER_ID, 'u1', 'Engram');
    appDb
      .prepare('INSERT INTO notes (id, userId, title, content, dateModified, isPinned, isShared, folderId, version) VALUES (?, ?, ?, ?, 1, 0, 0, ?, 1)')
      .run('user-n1', 'u1', 'My Note', 'hello', 'user-f1');
    appDb
      .prepare('INSERT INTO notes (id, userId, title, content, dateModified, isPinned, isShared, folderId, version) VALUES (?, ?, ?, ?, 2, 0, 0, ?, 1)')
      .run('engram:obs:42', 'u1', 'Engram Memory', 'synced content', ENGRAM_ROOT_FOLDER_ID);

    vi.resetModules();
    vi.doMock('./database', () => ({ getDb: () => appDb }));

    const notesRoute = await import('../../routes/api/notes/+server');
    const foldersRoute = await import('../../routes/api/folders/+server');

    const listNotesRes = await notesRoute.GET({
      url: new URL('http://localhost/api/notes'),
      request: new Request('http://localhost/api/notes'),
      locals: { user: { id: 'u1', username: 'alice' } },
    } as any);
    const listNotesJson = await listNotesRes.json();
    expect(listNotesJson.notes.map((n: { id: string }) => n.id)).toEqual(['user-n1']);
    expect(listNotesJson.notes.some((n: { id: string }) => isEngramNoteId(n.id))).toBe(false);

    const singleNoteRes = await notesRoute.GET({
      url: new URL('http://localhost/api/notes?id=engram:obs:42'),
      request: new Request('http://localhost/api/notes?id=engram:obs:42'),
      locals: { user: { id: 'u1', username: 'alice' } },
    } as any);
    const singleNoteJson = await singleNoteRes.json();
    expect(singleNoteJson.note).toMatchObject({ id: 'engram:obs:42', title: 'Engram Memory' });

    const listFoldersRes = await foldersRoute.GET({
      url: new URL('http://localhost/api/folders'),
      locals: { user: { id: 'u1', username: 'alice' } },
    } as any);
    const listFoldersJson = await listFoldersRes.json();
    expect(listFoldersJson.folders.map((f: { id: string }) => f.id)).toEqual(['user-f1']);
    expect(listFoldersJson.folders.some((f: { id: string }) => isEngramFolderId(f.id))).toBe(false);
  });
});

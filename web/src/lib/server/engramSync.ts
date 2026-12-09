import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { getDb } from './database';
import { enqueueGraphUpdate } from './graph/graphWorker';

const require = createRequire(import.meta.url);
const BetterSqlite3 = require('better-sqlite3') as typeof import('better-sqlite3');
type SqliteDatabase = Database.Database;

export const ENGRAM_NOTE_PREFIX = 'engram:obs:';
export const ENGRAM_FOLDER_PREFIX = 'engram:folder:';
export const ENGRAM_ROOT_FOLDER_ID = `${ENGRAM_FOLDER_PREFIX}root`;

export function isEngramNoteId(id: string): boolean {
  return id.startsWith(ENGRAM_NOTE_PREFIX);
}

export function isEngramFolderId(id: string): boolean {
  return id.startsWith(ENGRAM_FOLDER_PREFIX);
}

interface EngramObservationRow {
  id: number;
  title: string;
  content: string;
  type: string;
  project: string | null;
  scope: string;
  topic_key: string | null;
  created_at: string;
  updated_at: string;
}

interface ExistingNoteRow {
  id: string;
  title: string;
  content: string;
  dateModified: number;
  folderId: string | null;
}

interface ExistingFolderRow {
  id: string;
  name: string;
  parentFolderId: string | null;
}

export interface EngramSyncResult {
  skipped: boolean;
  reason?: string;
  userId?: string;
  totalObservations: number;
  inserted: number;
  updated: number;
  deleted: number;
  unchanged: number;
  foldersUpserted: number;
  foldersDeleted: number;
  changed: boolean;
}

export interface EngramSyncOptions {
  appDb: SqliteDatabase;
  userId: string;
  engramDbPath: string;
}

function parseSqliteTimestamp(value: string | null | undefined, fallback: number): number {
  if (!value) return fallback;
  const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeProjectName(project: string | null | undefined): string {
  const trimmed = (project ?? '').trim();
  return trimmed.length > 0 ? trimmed : 'general';
}

function projectFolderId(project: string): string {
  return `${ENGRAM_FOLDER_PREFIX}project:${project}`;
}

export function formatEngramObservationContent(obs: EngramObservationRow): string {
  const title = obs.title.trim() || `Engram #${obs.id}`;
  const project = normalizeProjectName(obs.project);
  const metaParts = [
    'Engram memory',
    `project: ${project}`,
    `scope: ${obs.scope || 'project'}`,
    `type: ${obs.type || 'observation'}`,
  ];
  if (obs.topic_key && obs.topic_key.trim()) {
    metaParts.push(`topic: ${obs.topic_key.trim()}`);
  }
  const body = obs.content.trim();
  return `# ${title}\n\n_${metaParts.join(' · ')}_\n\n${body}`;
}

/**
 * One-way read-only sync from Engram's SQLite store into a user's notes and
 * folders in app.db. Only touches rows with engram:obs: / engram:folder: IDs.
 */
export function syncEngramForUser(options: EngramSyncOptions): EngramSyncResult {
  const { appDb, userId, engramDbPath } = options;

  if (!existsSync(engramDbPath)) {
    return {
      skipped: true,
      reason: 'missing-db',
      userId,
      totalObservations: 0,
      inserted: 0,
      updated: 0,
      deleted: 0,
      unchanged: 0,
      foldersUpserted: 0,
      foldersDeleted: 0,
      changed: false,
    };
  }

  let observations: EngramObservationRow[] = [];
  const engramDb = new BetterSqlite3(engramDbPath, { readonly: true, fileMustExist: true });
  try {
    observations = engramDb
      .prepare(
        `SELECT id, title, content, type, project, scope, topic_key, created_at, updated_at
         FROM observations
         WHERE deleted_at IS NULL
         ORDER BY id ASC`
      )
      .all() as EngramObservationRow[];
  } finally {
    engramDb.close();
  }

  const now = Date.now();
  let inserted = 0;
  let updated = 0;
  let deleted = 0;
  let unchanged = 0;
  let foldersUpserted = 0;
  let foldersDeleted = 0;

  const tx = appDb.transaction(() => {
    const existingFolders = appDb
      .prepare(
        `SELECT id, name, parentFolderId FROM folders WHERE userId = ? AND id LIKE ?`
      )
      .all(userId, `${ENGRAM_FOLDER_PREFIX}%`) as ExistingFolderRow[];
    const existingFolderMap = new Map(existingFolders.map((f) => [f.id, f]));

    const desiredFolders = new Map<string, { name: string; parentFolderId: string | null }>();
    if (observations.length > 0) {
      desiredFolders.set(ENGRAM_ROOT_FOLDER_ID, { name: 'Engram', parentFolderId: null });
      for (const obs of observations) {
        const project = normalizeProjectName(obs.project);
        const fid = projectFolderId(project);
        if (!desiredFolders.has(fid)) {
          desiredFolders.set(fid, { name: project, parentFolderId: ENGRAM_ROOT_FOLDER_ID });
        }
      }
    }

    const upsertFolderStmt = appDb.prepare(
      `INSERT INTO folders (id, userId, name, parentFolderId, dateCreated, dateModified, sortOrder)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(userId, id) DO UPDATE SET
         name = excluded.name,
         parentFolderId = excluded.parentFolderId,
         dateModified = excluded.dateModified`
    );

    for (const [fid, folder] of desiredFolders) {
      const prev = existingFolderMap.get(fid);
      if (!prev || prev.name !== folder.name || prev.parentFolderId !== folder.parentFolderId) {
        upsertFolderStmt.run(fid, userId, folder.name, folder.parentFolderId, now, now, 0);
        foldersUpserted++;
      }
    }

    const deleteFolderStmt = appDb.prepare(`DELETE FROM folders WHERE userId = ? AND id = ?`);
    for (const prev of existingFolders) {
      if (!desiredFolders.has(prev.id)) {
        deleteFolderStmt.run(userId, prev.id);
        foldersDeleted++;
      }
    }

    const existingNotes = appDb
      .prepare(
        `SELECT id, title, content, dateModified, folderId FROM notes WHERE userId = ? AND id LIKE ?`
      )
      .all(userId, `${ENGRAM_NOTE_PREFIX}%`) as ExistingNoteRow[];
    const existingNoteMap = new Map(existingNotes.map((n) => [n.id, n]));

    const insertNoteStmt = appDb.prepare(
      `INSERT INTO notes (id, userId, title, content, dateModified, isPinned, isShared, folderId, version)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, 1)`
    );
    const updateNoteStmt = appDb.prepare(
      `UPDATE notes
       SET title = ?, content = ?, dateModified = ?, folderId = ?, version = version + 1
       WHERE userId = ? AND id = ?`
    );

    const activeNoteIds = new Set<string>();
    for (const obs of observations) {
      const noteId = `${ENGRAM_NOTE_PREFIX}${obs.id}`;
      activeNoteIds.add(noteId);

      const title = obs.title.trim() || `Engram #${obs.id}`;
      const content = formatEngramObservationContent(obs);
      const folderId = projectFolderId(normalizeProjectName(obs.project));
      const dateModified = parseSqliteTimestamp(obs.updated_at || obs.created_at, now);

      const prev = existingNoteMap.get(noteId);
      if (!prev) {
        insertNoteStmt.run(noteId, userId, title, content, dateModified, folderId);
        inserted++;
      } else if (
        prev.title !== title ||
        prev.content !== content ||
        prev.folderId !== folderId ||
        prev.dateModified !== dateModified
      ) {
        updateNoteStmt.run(title, content, dateModified, folderId, userId, noteId);
        updated++;
      } else {
        unchanged++;
      }
    }

    const deleteNoteStmt = appDb.prepare(`DELETE FROM notes WHERE userId = ? AND id = ?`);
    for (const prev of existingNotes) {
      if (!activeNoteIds.has(prev.id)) {
        deleteNoteStmt.run(userId, prev.id);
        deleted++;
      }
    }
  });

  tx();

  const changed = inserted + updated + deleted + foldersUpserted + foldersDeleted > 0;
  return {
    skipped: false,
    userId,
    totalObservations: observations.length,
    inserted,
    updated,
    deleted,
    unchanged,
    foldersUpserted,
    foldersDeleted,
    changed,
  };
}

export function resolveEngramSyncUserId(
  appDb: SqliteDatabase,
  configuredUser = process.env.ENGRAM_SYNC_USER
): string | null {
  const trimmed = configuredUser?.trim();
  if (trimmed) {
    const row = appDb
      .prepare('SELECT id FROM users WHERE id = ? OR username = ? LIMIT 1')
      .get(trimmed, trimmed) as { id: string } | undefined;
    return row?.id ?? null;
  }

  const users = appDb.prepare('SELECT id FROM users LIMIT 2').all() as Array<{ id: string }>;
  if (users.length === 1) {
    return users[0].id;
  }
  return null;
}

export function defaultEngramDbPath(): string {
  const configured = process.env.ENGRAM_DB_PATH?.trim();
  if (configured) return configured;
  return join(homedir(), '.engram', 'engram.db');
}

export function engramSyncEnabled(): boolean {
  return process.env.ENGRAM_SYNC_ENABLED === '1' && !process.env.VITEST;
}

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

let syncInFlight = false;

export function runEngramSyncOnce(): EngramSyncResult | null {
  if (syncInFlight) return null;
  syncInFlight = true;
  try {
    const appDb = getDb();
    const userId = resolveEngramSyncUserId(appDb);
    if (!userId) {
      return {
        skipped: true,
        reason: 'no-target-user',
        totalObservations: 0,
        inserted: 0,
        updated: 0,
        deleted: 0,
        unchanged: 0,
        foldersUpserted: 0,
        foldersDeleted: 0,
        changed: false,
      };
    }

    const result = syncEngramForUser({
      appDb,
      userId,
      engramDbPath: defaultEngramDbPath(),
    });

    if (result.changed) {
      enqueueGraphUpdate(userId, 'engram-sync');
    }

    return result;
  } catch (error) {
    console.warn('[engram-sync] sync failed', error);
    return null;
  } finally {
    syncInFlight = false;
  }
}

const SCHEDULER_KEY = Symbol.for('markdown-notes.engram-sync-scheduler');

export function startEngramSyncScheduler(): void {
  if (!engramSyncEnabled()) return;
  const globalState = globalThis as unknown as Record<symbol, unknown>;
  if (globalState[SCHEDULER_KEY]) return;

  const minutes = envNumber('ENGRAM_SYNC_INTERVAL_MINUTES', 5);
  const sweep = () => {
    const result = runEngramSyncOnce();
    if (result && !result.skipped && result.changed) {
      console.info(
        `[engram-sync] synced ${result.totalObservations} observations (+${result.inserted} ~${result.updated} -${result.deleted})`
      );
    }
  };

  const startup = setTimeout(sweep, 5_000);
  startup.unref?.();

  let interval: ReturnType<typeof setInterval> | null = null;
  if (minutes > 0) {
    interval = setInterval(sweep, minutes * 60 * 1000);
    interval.unref?.();
  }

  globalState[SCHEDULER_KEY] = { startup, interval };
}

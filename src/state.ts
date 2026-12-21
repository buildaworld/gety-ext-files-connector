/**
 * Local incremental state (SQLite via Deno's node:sqlite) under the connector's
 * dataDir. Gety's persisted `lastState` holds only a tiny checkpoint token; the
 * full per-file map lives here, keyed by normalized_path.
 *
 * Replay safety: the DB generation is only advanced after all updates for a poll
 * have been produced, and the returned state token carries that generation. If
 * Gety kept an older token after a failed poll, the next poll detects the
 * mismatch and performs a reconciling full re-index instead of trusting the
 * newer local DB blindly.
 */

import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { resolveDataDir } from './paths.ts';

export const STATE_VERSION = 2;

export type CursorInfo = {
	lastCompletedAt: string;
	scannedCandidates: number;
	processedThisPoll: number;
	pendingLimitHit: boolean;
	reconciliation: boolean;
};

export type ConnectorState = {
	version: typeof STATE_VERSION;
	generation: string | null;
	cursor: CursorInfo | null;
};

export type FileRecord = {
	normalizedPath: string;
	rootPath: string;
	relativePath: string;
	fileName: string;
	ruleName: string;
	mtimeMs: number;
	size: number;
	parserId: string;
	parserVersion: number;
	maxFileSizeKb: number;
	docId: string;
	deleted: boolean;
	indexedAt: number;
	/** Marker of the reconcile pass that delivered this row (Gety acked it). */
	reconciledMarker: string | null;
	/** Marker of the reconcile poll that emitted this row but is not acked yet. */
	pendingMarker: string | null;
};

export type FileRecordInput =
	& Omit<
		FileRecord,
		'deleted' | 'indexedAt' | 'reconciledMarker' | 'pendingMarker'
	>
	& {
		indexedAt?: number;
		reconciledMarker?: string | null;
		pendingMarker?: string | null;
	};

export function stateDbPath(dataDir: string): string {
	return join(dataDir, 'state.sqlite');
}

export function resolveStateDbPath(
	dataDir: unknown,
	homeDir: unknown,
	options: {
		connectorId?: string;
		platform?: string;
		env?: Record<string, string | undefined>;
	} = {},
): string {
	const dir = resolveDataDir(dataDir, homeDir, options);
	return stateDbPath(dir);
}

export function parseConnectorState(raw: unknown): ConnectorState | null {
	if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	if (record.version !== STATE_VERSION) return null;
	const generation =
		typeof record.generation === 'string' && record.generation !== ''
			? record.generation
			: null;
	return {
		version: STATE_VERSION,
		generation,
		cursor: record.cursor && typeof record.cursor === 'object'
			? (record.cursor as CursorInfo)
			: null,
	};
}

export function makeConnectorState(
	generation: string | null,
	cursor: CursorInfo | null,
): ConnectorState {
	return { version: STATE_VERSION, generation, cursor };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS files (
	normalized_path TEXT PRIMARY KEY,
	root_path TEXT NOT NULL,
	relative_path TEXT NOT NULL,
	file_name TEXT NOT NULL,
	rule_name TEXT NOT NULL,
	mtime_ms INTEGER NOT NULL,
	size INTEGER NOT NULL,
	parser_id TEXT NOT NULL,
	parser_version INTEGER NOT NULL,
	max_file_size_kb INTEGER NOT NULL,
	doc_id TEXT NOT NULL,
	deleted INTEGER NOT NULL DEFAULT 0,
	indexed_at INTEGER NOT NULL,
	reconciled_marker TEXT,
	pending_marker TEXT
);
CREATE INDEX IF NOT EXISTS idx_files_root ON files(root_path);
CREATE INDEX IF NOT EXISTS idx_files_deleted ON files(deleted);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`;

type RawRow = Record<string, unknown>;

function rowToRecord(row: RawRow): FileRecord {
	return {
		normalizedPath: String(row.normalized_path ?? ''),
		rootPath: String(row.root_path ?? ''),
		relativePath: String(row.relative_path ?? ''),
		fileName: String(row.file_name ?? ''),
		ruleName: String(row.rule_name ?? ''),
		mtimeMs: Number(row.mtime_ms ?? 0),
		size: Number(row.size ?? 0),
		parserId: String(row.parser_id ?? ''),
		parserVersion: Number(row.parser_version ?? 0),
		maxFileSizeKb: Number(row.max_file_size_kb ?? 0),
		docId: String(row.doc_id ?? ''),
		deleted: Number(row.deleted ?? 0) !== 0,
		indexedAt: Number(row.indexed_at ?? 0),
		reconciledMarker: row.reconciled_marker == null
			? null
			: String(row.reconciled_marker),
		pendingMarker: row.pending_marker == null
			? null
			: String(row.pending_marker),
	};
}

export class StateStore {
	readonly path: string;
	private readonly db: DatabaseSync;
	private closed = false;

	constructor(path: string) {
		this.path = path;
		try {
			Deno.mkdirSync(dirname(path), { recursive: true });
		} catch {
			// dataDir may already exist; surface a meaningful error below if not.
		}
		this.db = new DatabaseSync(path);
		this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
		this.db.exec(SCHEMA_SQL);
		// Forward migration for DBs created before marker columns existed.
		const columns = this.db.prepare('PRAGMA table_info(files)')
			.all() as RawRow[];
		const names = new Set(columns.map((column) => String(column.name)));
		if (!names.has('reconciled_marker')) {
			this.db.exec('ALTER TABLE files ADD COLUMN reconciled_marker TEXT');
		}
		if (!names.has('pending_marker')) {
			this.db.exec('ALTER TABLE files ADD COLUMN pending_marker TEXT');
		}
		try {
			Deno.chmodSync(path, 0o600);
		} catch {
			// chmod is best-effort (not available on Windows).
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}

	getMeta(key: string): string | null {
		const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(
			key,
		) as
			| RawRow
			| undefined;
		return row == null ? null : String(row.value ?? '');
	}

	setMeta(key: string, value: string): void {
		this.db.prepare(
			'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
		).run(key, value);
	}

	getGeneration(): string | null {
		const value = this.getMeta('generation');
		return value && value !== '' ? value : null;
	}

	/** True when a reconciling re-index pass has not yet covered every file. */
	isReconcilePending(): boolean {
		return this.getMeta('reconcile_pending') === '1';
	}

	setReconcilePending(pending: boolean): void {
		if (pending) {
			this.setMeta('reconcile_pending', '1');
		} else {
			this.db.prepare('DELETE FROM meta WHERE key = ?').run(
				'reconcile_pending',
			);
		}
	}

	getReconcileMarker(): string | null {
		const value = this.getMeta('reconcile_marker');
		return value && value !== '' ? value : null;
	}

	/**
	 * Start a reconciling pass: persist its marker and clear per-row markers so
	 * every live file is re-emitted once. A crash/abort mid-pass restarts the
	 * pass cleanly on the next poll.
	 */
	beginReconcile(marker: string): void {
		this.setMeta('reconcile_marker', marker);
		this.setMeta('reconcile_pending', '1');
		this.db.prepare(
			'UPDATE files SET reconciled_marker = NULL, pending_marker = NULL',
		).run();
	}

	/**
	 * Resolve the rows emitted by the previous reconcile poll. If Gety persisted
	 * that poll's state (acknowledged), its rows count as delivered for this
	 * pass; otherwise clear their inflight markers so they are re-emitted.
	 */
	resolveInflightReconcile(marker: string, acknowledged: boolean): void {
		if (acknowledged) {
			this.db.prepare(
				'UPDATE files SET reconciled_marker = ?, pending_marker = NULL WHERE pending_marker = ?',
			).run(marker, marker);
		} else {
			this.db.prepare('UPDATE files SET pending_marker = NULL').run();
		}
	}

	finishReconcile(): void {
		this.db.exec('BEGIN IMMEDIATE');
		try {
			this.db.prepare(
				'UPDATE files SET reconciled_marker = NULL, pending_marker = NULL',
			).run();
			this.db.prepare(
				"DELETE FROM meta WHERE key IN ('reconcile_pending', 'reconcile_marker')",
			).run();
			this.db.exec('COMMIT');
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
	}

	nextGeneration(): string {
		const generation = crypto.randomUUID();
		this.setMeta('generation', generation);
		return generation;
	}

	/** Number of live (non-tombstone) rows. */
	liveCount(): number {
		const row = this.db.prepare(
			'SELECT COUNT(*) AS n FROM files WHERE deleted = 0',
		).get() as RawRow | undefined;
		return Number(row?.n ?? 0);
	}

	allRows(): FileRecord[] {
		const rows = this.db.prepare('SELECT * FROM files').all() as RawRow[];
		return rows.map(rowToRecord);
	}

	getRow(normalizedPath: string): FileRecord | null {
		const row = this.db.prepare('SELECT * FROM files WHERE normalized_path = ?')
			.get(
				normalizedPath,
			) as RawRow | undefined;
		return row == null ? null : rowToRecord(row);
	}

	tombstones(): FileRecord[] {
		const rows = this.db.prepare('SELECT * FROM files WHERE deleted = 1')
			.all() as RawRow[];
		return rows.map(rowToRecord);
	}

	/** Deletes acknowledged tombstones; call only when lastState matches generation. */
	purgeAcknowledgedTombstones(): number {
		const result = this.db.prepare('DELETE FROM files WHERE deleted = 1').run();
		return Number(result.changes ?? 0);
	}

	/**
	 * Atomically apply changed rows and new tombstones.
	 * Upserts clear deleted=0 (a re-appearing file is live again).
	 */
	applyChanges(upserts: FileRecordInput[], tombstonePaths: string[]): void {
		const upsertStmt = this.db.prepare(`
			INSERT INTO files (
				normalized_path, root_path, relative_path, file_name, rule_name,
				mtime_ms, size, parser_id, parser_version, max_file_size_kb,
				doc_id, deleted, indexed_at, reconciled_marker, pending_marker
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
			ON CONFLICT(normalized_path) DO UPDATE SET
				root_path = excluded.root_path,
				relative_path = excluded.relative_path,
				file_name = excluded.file_name,
				rule_name = excluded.rule_name,
				mtime_ms = excluded.mtime_ms,
				size = excluded.size,
				parser_id = excluded.parser_id,
				parser_version = excluded.parser_version,
				max_file_size_kb = excluded.max_file_size_kb,
				doc_id = excluded.doc_id,
				deleted = 0,
				indexed_at = excluded.indexed_at,
				reconciled_marker = excluded.reconciled_marker,
				pending_marker = excluded.pending_marker
		`);
		const tombstoneStmt = this.db.prepare(
			'UPDATE files SET deleted = 1, indexed_at = ? WHERE normalized_path = ? AND deleted = 0',
		);
		const now = Date.now();
		this.db.exec('BEGIN IMMEDIATE');
		try {
			for (const record of upserts) {
				upsertStmt.run(
					record.normalizedPath,
					record.rootPath,
					record.relativePath,
					record.fileName,
					record.ruleName,
					record.mtimeMs,
					record.size,
					record.parserId,
					record.parserVersion,
					record.maxFileSizeKb,
					record.docId,
					record.indexedAt ?? now,
					record.reconciledMarker ?? null,
					record.pendingMarker ?? null,
				);
			}
			for (const path of tombstonePaths) {
				tombstoneStmt.run(now, path);
			}
			this.db.exec('COMMIT');
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
	}
}

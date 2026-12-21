/**
 * Gety connector for extended local file types (.eml, .log, .conf, ...).
 *
 * One poll discovers configured multi-path/multi-extension rules, compares each
 * file's (normalized_path, mtime_ms, size, parser_id/version, size cap) with its
 * local SQLite state, and streams Gety upserts/deletes in bounded batches.
 * Reads are strictly limited to configured roots (+ own stateDir); no network
 * calls, no subprocesses, no Gety database access, no attachment writes.
 */

import {
	Connector,
	del,
	type DocUpdate,
	type PollResult,
	upsert,
} from '@gety-ai/connector-sdk';
import type { ManifestConfig } from './gen/manifest.d.ts';
import {
	type ConnectorOptions,
	isPathSuppressed,
	parseConfig,
	type ScanRule,
} from './config.ts';
import { defaultRegistry, type ParserRegistry } from './parsers/index.ts';
import {
	buildWireDoc,
	type Candidate,
	discoverFiles,
	docIdForPath,
	parserMetaFor,
	readBoundedFile,
} from './scanner.ts';
import {
	type ConnectorState,
	type FileRecordInput,
	makeConnectorState,
	parseConnectorState,
	resolveStateDbPath,
	StateStore,
} from './state.ts';
import { throwIfAborted } from './parsers/mod.ts';

const LOG = 'gety_ext_files:';
const UPDATE_BATCH_COUNT = 12;
const UPDATE_BATCH_BYTES = 4 * 1024 * 1024;

function messageOf(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.length > 240 ? `${message.slice(0, 240)}...` : message;
}

function effectiveRuleSignature(rules: ScanRule[]): string {
	return rules
		.map((r) =>
			`${r.name}|${r.paths.join(',')}|${
				r.extensions.join(',')
			}|${r.maxFileSizeKb}|${r.parserId ?? 'auto'}`
		)
		.join(';');
}

export default class ExtFilesConnector
	extends Connector<ManifestConfig, ConnectorState> {
	private readonly registry: ParserRegistry = defaultRegistry();

	override onLoad(): void {
		const options = parseConfig(this.config, {
			registry: this.registry,
			homeDir: this.homeDir,
		});
		if (options.rules.length === 0) {
			console.info(
				`${LOG} no scan rules configured; standing by (dataDir=${
					this.dataDir || '(fallback)'
				})`,
			);
			return;
		}
		console.info(
			`${LOG} loaded ${options.rules.length} rule(s), ${
				options.rules.reduce((n, r) => n + r.paths.length, 0)
			} root(s); dataDir=${this.dataDir || '(fallback)'}`,
		);
		console.info(`${LOG} rules: ${effectiveRuleSignature(options.rules)}`);
	}

	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		const options: ConnectorOptions = parseConfig(this.config, {
			registry: this.registry,
			homeDir: this.homeDir,
		});
		const dbPath = resolveStateDbPath(this.dataDir, this.homeDir);
		const store = new StateStore(dbPath);
		try {
			throwIfAborted(this.signal);
			const previous = parseConnectorState(this.lastState);
			const stateGen = previous?.generation ?? null;
			const dbGen = store.getGeneration();
			const firstRun = stateGen == null && dbGen == null;
			// If Gety replayed an older state token after a failed poll (or local
			// DB was lost/reset), force a reconciling full re-index instead of
			// trusting a local DB ahead of Gety's index. A reconciling pass that
			// hit the per-poll budget or a skipped file stays marked until every
			// candidate has been re-emitted, otherwise files past the budget
			// would be treated as unchanged and never reach Gety.
			const pendingReconcile = store.isReconcilePending();
			const mismatch = !firstRun && stateGen !== dbGen;
			const reconcile = pendingReconcile || mismatch;
			let reconcileMarker = pendingReconcile
				? store.getReconcileMarker()
				: null;
			if (pendingReconcile && (reconcileMarker == null || stateGen == null)) {
				// Gety lost its state entirely (or the local marker is gone): start a
				// clean full pass rather than assuming earlier rows were delivered.
				reconcileMarker = crypto.randomUUID();
				store.beginReconcile(reconcileMarker);
			} else if (pendingReconcile) {
				// Previous reconcile poll: only rows whose returned state Gety
				// persisted count as delivered. If Gety replayed an older state, clear
				// that poll's inflight markers so those rows are re-emitted instead of
				// being skipped as already done.
				store.resolveInflightReconcile(
					reconcileMarker!,
					stateGen === dbGen,
				);
			} else if (reconcile) {
				// New pass: persist marker and clear per-row markers so every live
				// file is re-emitted once, across as many polls as the budget needs.
				reconcileMarker = crypto.randomUUID();
				store.beginReconcile(reconcileMarker);
			}
			if (stateGen != null && dbGen != null && stateGen === dbGen) {
				const purged = store.purgeAcknowledgedTombstones();
				if (purged > 0) {
					console.info(`${LOG} purged ${purged} acknowledged tombstone(s)`);
				}
			}

			const discovery = await discoverFiles(options, this.registry, {
				homeDir: this.homeDir,
				signal: this.signal,
				logger: (message) => console.warn(message),
			});
			throwIfAborted(this.signal);
			const rows = store.allRows();
			const rowByPath = new Map(rows.map((row) => [row.normalizedPath, row]));
			const configuredRoots = new Set(discovery.configuredRoots);

			const tombstoneRows: { normalizedPath: string; docId: string }[] = [];
			const tombstonePaths: string[] = [];
			if (reconcile) {
				for (const row of rows) {
					if (row.deleted) {
						tombstoneRows.push({
							normalizedPath: row.normalizedPath,
							docId: row.docId,
						});
					}
				}
			}
			for (const row of rows) {
				if (row.deleted) continue;
				let remove = false;
				if (!configuredRoots.has(row.rootPath)) {
					// Rule/path removed from config: intentionally out of scope.
					remove = true;
				} else if (isPathSuppressed(row.normalizedPath, options)) {
					// Extension explicitly disabled (or now covered by Gety native
					// skip): hand it back / drop the old index even if the root is
					// temporarily unavailable; other suffix rows remain protected.
					remove = true;
				} else if (
					discovery.completeRoots.has(row.rootPath) &&
					!discovery.candidates.has(row.normalizedPath)
				) {
					// Root fully walked and file is gone (or excluded/renamed).
					remove = true;
				}
				// If a configured root is missing/unreadable/incomplete, leave its
				// previously indexed rows untouched: never mass-delete on unmounted disk.
				if (remove) {
					tombstoneRows.push({
						normalizedPath: row.normalizedPath,
						docId: row.docId,
					});
					tombstonePaths.push(row.normalizedPath);
				}
			}

			const candidatesSorted = [...discovery.candidates.values()].sort((a, b) =>
				a.normalizedPath.localeCompare(b.normalizedPath)
			);
			const changed: Candidate[] = [];
			for (const candidate of candidatesSorted) {
				const row = rowByPath.get(candidate.normalizedPath);
				const fieldsUnchanged = row != null && !row.deleted &&
					row.mtimeMs === candidate.mtimeMs &&
					row.size === candidate.size &&
					row.parserId === candidate.parser.id &&
					row.parserVersion === candidate.parser.version &&
					row.maxFileSizeKb === candidate.maxFileSizeKb &&
					row.rootPath === candidate.rootPath &&
					row.ruleName === candidate.ruleName;
				// During a reconcile pass a row is skipped only once re-emitted under
				// this pass's marker; changed files and rows past an earlier budget
				// cutoff still need an upsert.
				const unchanged = reconcile
					? fieldsUnchanged && row?.reconciledMarker === reconcileMarker
					: fieldsUnchanged;
				if (!unchanged) changed.push(candidate);
			}
			const toProcess = changed.slice(0, options.maxFilesPerPoll);
			const pendingLimitHit = changed.length > toProcess.length;
			if (pendingLimitHit) {
				console.info(
					`${LOG} per-poll budget ${options.maxFilesPerPoll}: processed ${toProcess.length}/${changed.length} changed files; remaining continue next poll`,
				);
			}
			console.info(
				`${LOG} scan candidates=${discovery.candidates.size} changed=${changed.length} tombstones=${tombstoneRows.length} reconcile=${reconcile} budget=${options.maxFilesPerPoll}`,
			);

			let batch: DocUpdate[] = [];
			let batchBytes = 0;
			let lastProgressAt = Date.now();
			const flushBatch = (): DocUpdate[] => {
				const out = batch;
				batch = [];
				batchBytes = 0;
				return out;
			};

			for (const row of tombstoneRows) {
				batch.push(del(row.docId));
				batchBytes += 256;
				if (
					batch.length >= UPDATE_BATCH_COUNT || batchBytes >= UPDATE_BATCH_BYTES
				) {
					yield { updates: flushBatch() };
					throwIfAborted(this.signal);
				}
			}

			const upserts: FileRecordInput[] = [];
			let processed = 0;
			let failed = 0;
			for (const candidate of toProcess) {
				throwIfAborted(this.signal);
				try {
					const bounded = await readBoundedFile(candidate, this.signal);
					throwIfAborted(this.signal);
					const meta = parserMetaFor(candidate, bounded, this.signal);
					const parsed = await candidate.parser.parse(bounded.bytes, meta);
					throwIfAborted(this.signal);
					const docId = await docIdForPath(candidate.normalizedPath);
					const doc = buildWireDoc(
						candidate,
						parsed,
						docId,
						bounded.truncated,
						bounded.originalSize,
					);
					batch.push(upsert(doc));
					batchBytes += Math.max(
						1024,
						(doc.content?.length ?? 0) * 3 +
							JSON.stringify(doc.metadata ?? {}).length * 3 + 4096,
					);
					upserts.push({
						normalizedPath: candidate.normalizedPath,
						rootPath: candidate.rootPath,
						relativePath: candidate.relativePath,
						fileName: candidate.fileName,
						ruleName: candidate.ruleName,
						mtimeMs: candidate.mtimeMs,
						size: candidate.size,
						parserId: candidate.parser.id,
						parserVersion: candidate.parser.version,
						maxFileSizeKb: candidate.maxFileSizeKb,
						docId,
						reconciledMarker: null,
						pendingMarker: reconcile ? reconcileMarker : null,
					});
					processed += 1;
				} catch (error) {
					if (this.signal.aborted) throw error;
					if (error instanceof Error && error.name === 'AbortError') {
						throw error;
					}
					failed += 1;
					console.warn(
						`${LOG} skipped ${candidate.normalizedPath}: ${messageOf(error)}`,
					);
					continue;
				}
				if (
					batch.length >= UPDATE_BATCH_COUNT ||
					batchBytes >= UPDATE_BATCH_BYTES
				) {
					yield { updates: flushBatch() };
					throwIfAborted(this.signal);
				}
				if (Date.now() - lastProgressAt > 5000) {
					lastProgressAt = Date.now();
					console.info(
						`${LOG} processed ${processed}/${toProcess.length} changed files (${failed} skipped)`,
					);
				}
			}

			// Commit local state only after all updates have been produced. If the
			// generator is cancelled before this point, the DB remains at the old
			// generation and a retry replays safely.
			throwIfAborted(this.signal);
			let newGeneration = dbGen;
			const dbChanged = upserts.length > 0 || tombstonePaths.length > 0;
			if (dbChanged || reconcile || dbGen == null) {
				if (dbChanged) {
					store.applyChanges(upserts, tombstonePaths);
				}
				newGeneration = store.nextGeneration();
			}
			if (reconcile) {
				if (pendingLimitHit || failed > 0) {
					store.setReconcilePending(true);
				} else {
					store.finishReconcile();
				}
			}
			const cursor = {
				lastCompletedAt: new Date().toISOString(),
				scannedCandidates: discovery.candidates.size,
				processedThisPoll: processed,
				pendingLimitHit,
				reconciliation: reconcile,
			};
			const nextState = makeConnectorState(newGeneration, cursor);
			const finalBatch = flushBatch();
			yield { updates: finalBatch, state: nextState };
			if (failed > 0) {
				console.warn(
					`${LOG} poll completed with ${failed} skipped file(s); they will retry next poll`,
				);
			}
		} finally {
			store.close();
		}
	}
}

import assert from 'node:assert/strict';
import {
	type FileRecordInput,
	makeConnectorState,
	parseConnectorState,
	resolveStateDbPath,
	STATE_VERSION,
	StateStore,
} from '../src/state.ts';
import { withTempDir } from './helpers.ts';

function record(
	path: string,
	overrides: Partial<FileRecordInput> = {},
): FileRecordInput {
	return {
		normalizedPath: path,
		rootPath: '/root',
		relativePath: path.replace('/root/', ''),
		fileName: 'f.log',
		ruleName: 'rule',
		mtimeMs: 1000,
		size: 10,
		parserId: 'plain_text',
		parserVersion: 1,
		maxFileSizeKb: 1024,
		docId: 'extfile:' + path,
		...overrides,
	};
}

Deno.test('StateStore applies upserts, tombstones, purge and generation tokens', async () => {
	await withTempDir((dir) => {
		const dbPath = resolveStateDbPath(`${dir}/data`, '/home');
		const store = new StateStore(dbPath);
		try {
			assert.equal(store.getGeneration(), null);
			assert.equal(store.liveCount(), 0);
			store.applyChanges([record('/root/a.log'), record('/root/b.log')], []);
			assert.equal(store.liveCount(), 2);
			assert.equal(store.getRow('/root/a.log')?.deleted, false);
			store.applyChanges([], ['/root/b.log']);
			assert.equal(store.liveCount(), 1);
			assert.equal(store.tombstones().length, 1);
			assert.equal(store.getRow('/root/b.log')?.deleted, true);
			// Re-appearing file clears tombstone.
			store.applyChanges([record('/root/b.log', { size: 20 })], []);
			assert.equal(store.liveCount(), 2);
			assert.equal(store.tombstones().length, 0);
			// Tombstone and purge.
			store.applyChanges([], ['/root/a.log']);
			assert.equal(store.purgeAcknowledgedTombstones(), 1);
			assert.equal(store.getRow('/root/a.log'), null);
			const gen1 = store.nextGeneration();
			const gen2 = store.nextGeneration();
			assert.notEqual(gen1, gen2);
			assert.equal(store.getGeneration(), gen2);
		} finally {
			store.close();
		}
	});
});

Deno.test('connector state token validation and dataDir resolution', async () => {
	const state = makeConnectorState('gen-1', {
		lastCompletedAt: '2026-12-21T00:00:00.000Z',
		scannedCandidates: 3,
		processedThisPoll: 2,
		pendingLimitHit: true,
		reconciliation: false,
	});
	assert.deepEqual(parseConnectorState(state), state);
	assert.equal(
		parseConnectorState({
			version: STATE_VERSION,
			generation: 'x',
			cursor: null,
		})?.generation,
		'x',
	);
	assert.equal(parseConnectorState({ version: 1, generation: 'x' }), null);
	assert.equal(parseConnectorState('bad'), null);
	await withTempDir((dir) => {
		assert.equal(
			resolveStateDbPath(`${dir}/data`, ''),
			`${dir}/data/state.sqlite`,
		);
	});
});

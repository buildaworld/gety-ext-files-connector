import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { PollResult } from '@gety-ai/connector-sdk';
import type { ManifestConfig } from '../src/gen/manifest.d.ts';
import ExtFilesConnector from '../src/index.ts';
import { plainTextParser } from '../src/parsers/plain_text.ts';
import {
	type ConnectorState,
	resolveStateDbPath,
	StateStore,
} from '../src/state.ts';
import { base64FromText, utf8Bytes, withTempDir } from './helpers.ts';

class Harness extends ExtFilesConnector {
	setInput(input: {
		config: Record<string, unknown>;
		dataDir: string;
		homeDir?: string;
		lastState?: unknown;
		signal?: AbortSignal;
	}): void {
		this.config = input.config as unknown as ManifestConfig;
		this.dataDir = input.dataDir;
		this.homeDir = input.homeDir ?? '';
		this.lastState = (input.lastState ?? null) as ConnectorState | null;
		this.signal = input.signal ?? new AbortController().signal;
	}

	async run(): Promise<PollResult[]> {
		const results: PollResult[] = [];
		for await (const result of this.poll()) results.push(result);
		return results;
	}
}

type JsonMeta = Record<string, unknown>;
function meta(doc: { metadata?: unknown } | undefined): JsonMeta {
	return (doc?.metadata ?? {}) as JsonMeta;
}

function flattenUpdates(results: PollResult[]) {
	const updates = results.flatMap((r) => r.updates);
	return {
		updates,
		upserts: updates.filter((u) => u.kind === 'upsert'),
		deletes: updates.filter((u) => u.kind === 'delete'),
		state: results.at(-1)?.state as ConnectorState | undefined,
	};
}

function simpleEml(subject: string, body: string): Uint8Array {
	return utf8Bytes(
		`Subject: =?UTF-8?B?${
			base64FromText(subject)
		}?=\r\nFrom: a@example.com\r\nDate: Mon, 21 Dec 2026 08:00:00 +0800\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${body}\r\n`,
	);
}

async function poll(
	config: Record<string, unknown>,
	dataDir: string,
	homeDir: string,
	lastState?: unknown,
	signal?: AbortSignal,
) {
	const connector = new Harness();
	connector.setInput({ config, dataDir, homeDir, lastState, signal });
	return flattenUpdates(await connector.run());
}

Deno.test('connector indexes multi-path/multi-extension files, excludes, truncates, and is incremental/tombstone-safe', async () => {
	await withTempDir(async (dir) => {
		const emailRoot = join(dir, 'Email');
		const logsRoot = join(dir, 'logs');
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(emailRoot, { recursive: true });
		await Deno.mkdir(join(logsRoot, 'archive'), { recursive: true });
		await Deno.mkdir(join(logsRoot, '.git'), { recursive: true });
		await Deno.mkdir(homeDir, { recursive: true });

		await Deno.writeFile(
			join(emailRoot, 'a.eml'),
			simpleEml('测试邮件', '邮件正文 alpha'),
		);
		await Deno.writeTextFile(join(logsRoot, 'app.log'), 'log α\nline2\n');
		await Deno.writeTextFile(join(logsRoot, 'settings.yaml'), 'key: 值\n');
		await Deno.writeTextFile(
			join(logsRoot, 'notes.xyz'),
			'unknown extension text\n',
		);
		await Deno.writeTextFile(
			join(logsRoot, 'big.log'),
			'START_HEAD\n' + 'x'.repeat(9000) + '\nEND_TAIL',
		);
		await Deno.writeTextFile(
			join(logsRoot, 'archive', 'radio.log'),
			'EXCLUDED_ARCHIVE',
		);
		await Deno.writeTextFile(
			join(logsRoot, '.git', 'config.log'),
			'EXCLUDED_GIT',
		);
		// Symlink must be skipped (never follow it outside configured root).
		await Deno.writeTextFile(join(dir, 'outside.log'), 'EXCLUDED_SYMLINK');
		let symlinkCreated = false;
		try {
			await Deno.symlink(join(dir, 'outside.log'), join(logsRoot, 'link.log'));
			symlinkCreated = true;
		} catch {
			// Symlink creation may be unavailable on some test filesystems.
		}

		const rules = JSON.stringify([
			{
				name: 'emails',
				paths: [emailRoot],
				extensions: ['.eml'],
			},
			{
				name: 'logs',
				paths: [logsRoot],
				extensions: ['.log', '.yaml', '.xyz'],
				exclude_patterns: ['archive/'],
				max_file_size_kb: 1,
			},
		]);
		const config = { rules, max_file_size_kb: 4, max_files_per_poll: 100 };

		const first = await poll(config, dataDir, homeDir);
		assert.equal(first.upserts.length, 5);
		assert.equal(first.deletes.length, 0);
		assert.ok(first.state?.generation);
		assert.equal(first.state?.cursor?.scannedCandidates, 5);
		assert.equal(first.state?.cursor?.pendingLimitHit, false);
		const docs = new Map(
			first.upserts.map((u) => [u.doc.id, u.doc]),
		);
		const docByTitle = new Map(
			first.upserts.map((u) => [u.doc.title, u.doc]),
		);
		const emailDoc = docByTitle.get('测试邮件');
		assert.ok(emailDoc);
		assert.equal(meta(emailDoc).parser, 'eml_mime');
		assert.equal(emailDoc.doc_type, 'file:eml');
		assert.ok(emailDoc.content?.includes('邮件正文 alpha'));
		const logsDoc = docByTitle.get('app.log');
		assert.ok(logsDoc);
		assert.equal(meta(logsDoc).parser, 'plain_text');
		assert.equal(logsDoc.doc_type, 'file:log');
		const yamlDoc = docByTitle.get('settings.yaml');
		assert.ok(yamlDoc?.content?.includes('key: 值'));
		const xyzDoc = docByTitle.get('notes.xyz');
		assert.equal(meta(xyzDoc).parser, 'plain_text'); // unknown suffix fallback
		const bigDoc = docByTitle.get('big.log');
		assert.equal(meta(bigDoc).truncated, true);
		assert.ok(bigDoc?.content?.includes('TRUNCATED_BY_GETY_EXT_FILES'));
		assert.ok(Number(bigDoc?.original_file_size) > 1024);

		const titles = new Set([...docs.values()].map((d) => d.title));
		assert.ok(!titles.has('radio.log'));
		assert.ok(!titles.has('config.log'));
		assert.ok(!titles.has('link.log'));
		assert.ok(!titles.has('outside.log'));
		if (symlinkCreated) {
			assert.equal(first.state?.cursor?.pendingLimitHit, false);
		}
		const allDocIds = [...docs.keys()];
		assert.equal(new Set(allDocIds).size, allDocIds.length);

		// Second poll with acked state: no changes, same generation.
		const second = await poll(config, dataDir, homeDir, first.state);
		assert.equal(second.updates.length, 0);
		assert.equal(second.state?.generation, first.state?.generation);

		// Change one file -> exactly one upsert.
		await Deno.writeTextFile(
			join(logsRoot, 'app.log'),
			'log α changed\nline2\n',
		);
		const third = await poll(config, dataDir, homeDir, second.state);
		assert.equal(third.upserts.length, 1);
		assert.equal(third.deletes.length, 0);
		assert.equal(third.upserts[0].doc.id, logsDoc.id);
		assert.ok(third.upserts[0].doc.content?.includes('changed'));
		assert.notEqual(third.state?.generation, second.state?.generation);

		// Delete app.log -> exactly one delete tombstone, never upsert.
		await Deno.remove(join(logsRoot, 'app.log'));
		const fourth = await poll(config, dataDir, homeDir, third.state);
		assert.equal(fourth.upserts.length, 0);
		assert.equal(fourth.deletes.length, 1);
		assert.equal(fourth.deletes[0].id, logsDoc.id);
		assert.ok(fourth.state?.generation);

		// Acked next poll: tombstone purge and no repeated deletes.
		const fifth = await poll(config, dataDir, homeDir, fourth.state);
		assert.equal(fifth.updates.length, 0);
		const store = new StateStore(resolveStateDbPath(dataDir, homeDir));
		try {
			assert.equal(store.tombstones().length, 0);
			assert.equal(store.getRow(join(logsRoot, 'app.log')), null);
		} finally {
			store.close();
		}

		// Parser version bump re-indexes only files using that parser.
		const originalVersion = plainTextParser.version;
		try {
			(plainTextParser as unknown as { version: number }).version =
				originalVersion + 1;
			const sixth = await poll(config, dataDir, homeDir, fifth.state);
			assert.equal(sixth.upserts.length, 3); // settings.yaml, notes.xyz, big.log
			assert.ok(
				sixth.upserts.every((u) => meta(u.doc).parser === 'plain_text'),
			);
			assert.ok(!sixth.upserts.some((u) => u.doc.title === '测试邮件'));

			// Missing/unmounted root must never tombstone previously indexed files.
			const movedRoot = join(dir, 'logs moved');
			await Deno.rename(logsRoot, movedRoot);
			try {
				const seventh = await poll(config, dataDir, homeDir, sixth.state);
				assert.equal(seventh.updates.length, 0);
			} finally {
				await Deno.rename(movedRoot, logsRoot);
			}
			const eighth = await poll(config, dataDir, homeDir, sixth.state);
			assert.equal(eighth.updates.length, 0);
		} finally {
			(plainTextParser as unknown as { version: number }).version =
				originalVersion;
		}
	});
});

Deno.test('connector per-poll budget persists cursor/resumes remaining changes next poll', async () => {
	await withTempDir(async (dir) => {
		const root = join(dir, 'files');
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(root, { recursive: true });
		await Deno.mkdir(homeDir, { recursive: true });
		await Deno.writeTextFile(join(root, '1.log'), 'one\n');
		await Deno.writeTextFile(join(root, '2.log'), 'two\n');
		const rules = JSON.stringify([
			{ name: 'logs', paths: [root], extensions: ['.log'] },
		]);
		const config = { rules, max_files_per_poll: 1 };

		const first = await poll(config, dataDir, homeDir);
		assert.equal(first.upserts.length, 1);
		assert.equal(first.state?.cursor?.pendingLimitHit, true);
		const second = await poll(config, dataDir, homeDir, first.state);
		assert.equal(second.upserts.length, 1);
		assert.equal(second.state?.cursor?.pendingLimitHit, false);
		assert.notEqual(first.upserts[0].doc.id, second.upserts[0].doc.id);
		const third = await poll(config, dataDir, homeDir, second.state);
		assert.equal(third.updates.length, 0);
	});
});

Deno.test('connector cancel via AbortSignal prevents poll output/writes', async () => {
	await withTempDir(async (dir) => {
		const root = join(dir, 'files');
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(root, { recursive: true });
		await Deno.mkdir(homeDir, { recursive: true });
		await Deno.writeTextFile(join(root, 'a.log'), 'hello\n');
		const rules = JSON.stringify([
			{ name: 'logs', paths: [root], extensions: ['.log'] },
		]);
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(() =>
			poll({ rules }, dataDir, homeDir, null, controller.signal)
		);
	});
});

Deno.test('reconcile after stale/missing state re-emits every file even across per-poll budgets', async () => {
	await withTempDir(async (dir) => {
		const root = join(dir, 'files');
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(root, { recursive: true });
		await Deno.mkdir(homeDir, { recursive: true });
		await Deno.writeTextFile(join(root, 'a.log'), 'alpha\n');
		await Deno.writeTextFile(join(root, 'b.log'), 'bravo\n');
		await Deno.writeTextFile(join(root, 'c.log'), 'charlie\n');
		const rules = JSON.stringify([
			{ name: 'logs', paths: [root], extensions: ['.log'] },
		]);
		const initial = await poll(
			{ rules, max_files_per_poll: 100 },
			dataDir,
			homeDir,
		);
		assert.equal(initial.upserts.length, 3);

		// Gety lost its state token while the local DB survived. With a budget of
		// 1, reconcile must stay pending until all 3 files are re-emitted, rather
		// than marking the remaining two unchanged after the first poll.
		const replayBudget = { rules, max_files_per_poll: 1 };
		const replay1 = await poll(replayBudget, dataDir, homeDir, null);
		assert.equal(replay1.upserts.length, 1);
		assert.equal(replay1.state?.cursor?.reconciliation, true);

		// Simulate Gety failing to persist replay1's state: the next poll sees the
		// older initial.state token, so replay1's inflight file must be re-emitted
		// rather than skipped forever.
		const retryUnacked = await poll(
			replayBudget,
			dataDir,
			homeDir,
			initial.state,
		);
		assert.equal(retryUnacked.upserts.length, 1);
		assert.equal(retryUnacked.state?.cursor?.reconciliation, true);
		assert.equal(
			retryUnacked.upserts[0].doc.id,
			replay1.upserts[0].doc.id,
		);

		const replay2 = await poll(
			replayBudget,
			dataDir,
			homeDir,
			retryUnacked.state,
		);
		assert.equal(replay2.upserts.length, 1);
		assert.equal(replay2.state?.cursor?.reconciliation, true);
		const replay3 = await poll(replayBudget, dataDir, homeDir, replay2.state);
		assert.equal(replay3.upserts.length, 1);
		assert.equal(replay3.state?.cursor?.reconciliation, true);
		const ids = [
			...retryUnacked.upserts,
			...replay2.upserts,
			...replay3.upserts,
		].map((u) => u.doc.id);
		assert.equal(new Set(ids).size, 3);
		const settled = await poll(replayBudget, dataDir, homeDir, replay3.state);
		assert.equal(settled.updates.length, 0);
		assert.equal(settled.state?.cursor?.reconciliation, false);

		// A stale older generation token triggers the same safe reconciliation.
		const stale = await poll(replayBudget, dataDir, homeDir, initial.state);
		assert.equal(stale.state?.cursor?.reconciliation, true);
		assert.equal(stale.upserts.length, 1);
	});
});

Deno.test('connector eml head_only truncation strips truncated inline data URI and never reads tail attachment Base64', async () => {
	await withTempDir(async (dir) => {
		const root = join(dir, 'Email');
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(root, { recursive: true });
		await Deno.mkdir(homeDir, { recursive: true });
		const fakePng = 'iVBORw0KGgo' + 'A'.repeat(5000);
		const email = [
			'Subject: 大邮件内联图',
			'From: sender@example.com',
			'MIME-Version: 1.0',
			'Content-Type: multipart/mixed; boundary="outer"',
			'',
			'--outer',
			'Content-Type: text/plain; charset=UTF-8',
			'Content-Transfer-Encoding: 8bit',
			'',
			'<html><body><p>头部可见正文</p>',
			`<img src="data:image/png;base64,${fakePng}">`,
			'</body></html>',
			'--outer',
			'Content-Type: application/pdf; name="tail.pdf"',
			'Content-Disposition: attachment; filename="tail.pdf"',
			'Content-Transfer-Encoding: base64',
			'',
			base64FromText('TAIL_ATTACHMENT_SECRET_BEGIN'),
			'--outer--',
			'',
		].join('\r\n');
		const emailPath = join(root, 'inline-big.eml');
		await Deno.writeTextFile(emailPath, email);
		const rules = JSON.stringify([
			{
				name: 'emails',
				paths: [root],
				extensions: ['.eml'],
				max_file_size_kb: 1,
			},
		]);
		const first = await poll(
			{ rules, max_files_per_poll: 100 },
			dataDir,
			homeDir,
		);
		assert.equal(first.upserts.length, 1);
		const doc = first.upserts[0].doc;
		assert.equal(doc.title, '大邮件内联图');
		assert.equal(meta(doc).truncated, true);
		assert.equal(meta(doc).body_source, 'text/plain');
		assert.ok(meta(doc).attachments === '');
		assert.ok(doc.content?.includes('头部可见正文'));
		assert.ok(doc.content?.includes('仅解析头部摘录（不读取尾部附件区）'));
		assert.ok(!doc.content?.includes('data:image'));
		assert.ok(!doc.content?.includes('iVBOR'));
		assert.ok(!doc.content?.includes('TAIL_ATTACHMENT_SECRET_BEGIN'));
		assert.ok((doc.content?.length ?? 0) < 2000);
		assert.ok(
			!/[A-Za-z0-9+/]{120,}/.test(
				(doc.content ?? '') + JSON.stringify(doc.metadata ?? {}),
			),
		);
		assert.ok(Number(doc.original_file_size) > 1024);
	});
});

Deno.test('disabled_extensions tombstones indexed docs for that suffix and keeps others indexed', async () => {
	await withTempDir(async (dir) => {
		const root = join(dir, 'files');
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(root, { recursive: true });
		await Deno.mkdir(homeDir, { recursive: true });
		await Deno.writeFile(
			join(root, 'mail.eml'),
			simpleEml('Mail', 'mail body'),
		);
		await Deno.writeTextFile(join(root, 'app.log'), 'log body\n');
		await Deno.writeTextFile(join(root, 'note.ini'), 'key=value\n');
		const rules = JSON.stringify([
			{
				name: 'all',
				paths: [root],
				extensions: ['.eml', '.log', '.ini'],
			},
		]);
		const baseConfig = { rules, max_files_per_poll: 100 };
		const first = await poll(baseConfig, dataDir, homeDir);
		assert.equal(first.upserts.length, 3);
		const emailId = first.upserts.find((u) => u.doc.title === 'Mail')?.doc
			.id;
		const logId = first.upserts.find((u) => u.doc.title === 'app.log')?.doc
			.id;
		assert.ok(emailId && logId);

		// Adding .eml to disabled_extensions removes only the .eml document, even
		// while its root is temporarily unavailable (other rows stay protected).
		const disableEml = {
			...baseConfig,
			disabled_extensions: '["EML"]',
		};
		const movedRoot = join(dir, 'files moved');
		await Deno.rename(root, movedRoot);
		let second;
		try {
			second = await poll(disableEml, dataDir, homeDir, first.state);
		} finally {
			await Deno.rename(movedRoot, root);
		}
		assert.equal(second.upserts.length, 0);
		assert.equal(second.deletes.length, 1);
		assert.equal(second.deletes[0].id, emailId);

		// Acknowledged next poll must not repeat the delete or remove others.
		const third = await poll(disableEml, dataDir, homeDir, second.state);
		assert.equal(third.updates.length, 0);

		// Comma-separated disabled list also accepts .log and leaves .ini alone.
		const disableMailAndLogs = {
			...baseConfig,
			disabled_extensions: 'eml, .log',
		};
		const fourth = await poll(
			disableMailAndLogs,
			dataDir,
			homeDir,
			third.state,
		);
		assert.equal(fourth.upserts.length, 0);
		assert.equal(fourth.deletes.length, 1);
		assert.equal(fourth.deletes[0].id, logId);

		// Re-enabling .log lets it be indexed again while .eml stays disabled.
		const reenableLogs = {
			...baseConfig,
			disabled_extensions: '["eml"]',
		};
		const fifth = await poll(reenableLogs, dataDir, homeDir, fourth.state);
		assert.equal(fifth.upserts.length, 1);
		assert.equal(fifth.upserts[0].doc.id, logId);
		assert.equal(fifth.deletes.length, 0);
	});
});

Deno.test('skip_gety_native_extensions defaults to skipping .pdf/.txt and allows them when off', async () => {
	await withTempDir(async (dir) => {
		const root = join(dir, 'files');
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(root, { recursive: true });
		await Deno.mkdir(homeDir, { recursive: true });
		await Deno.writeTextFile(join(root, 'doc.pdf'), 'PDF placeholder text\n');
		await Deno.writeTextFile(join(root, 'readme.txt'), 'text note body\n');
		await Deno.writeTextFile(join(root, 'app.log'), 'log body\n');
		const rules = JSON.stringify([
			{
				name: 'mixed',
				paths: [root],
				extensions: ['.pdf', '.txt', '.log'],
			},
		]);
		const skipConfig = { rules, max_files_per_poll: 100 };
		const first = await poll(skipConfig, dataDir, homeDir);
		assert.equal(first.upserts.length, 1);
		assert.equal(first.upserts[0].doc.title, 'app.log');
		assert.equal(first.state?.cursor?.scannedCandidates, 1);

		const allowConfig = {
			...skipConfig,
			skip_gety_native_extensions: false,
		};
		const second = await poll(allowConfig, dataDir, homeDir, first.state);
		assert.equal(second.upserts.length, 2);
		assert.deepEqual(
			new Set(second.upserts.map((u) => u.doc.title)),
			new Set(['doc.pdf', 'readme.txt']),
		);
		assert.ok(
			second.upserts.every((u) => meta(u.doc).parser === 'plain_text'),
		);

		// Turning the default guard back on tombstones the newly allowed natives.
		const third = await poll(skipConfig, dataDir, homeDir, second.state);
		assert.equal(third.upserts.length, 0);
		assert.equal(third.deletes.length, 2);
		assert.deepEqual(
			new Set(third.deletes.map((d) => d.id)),
			new Set(second.upserts.map((u) => u.doc.id)),
		);
	});
});

Deno.test('wildcard rules resolve real suffixes for parser routing and native suppression', async () => {
	await withTempDir(async (dir) => {
		const root = join(dir, 'files');
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(root, { recursive: true });
		await Deno.mkdir(homeDir, { recursive: true });
		await Deno.writeFile(
			join(root, 'mail.eml'),
			simpleEml('Wildcard mail', 'wildcard body'),
		);
		await Deno.writeTextFile(join(root, 'doc.pdf'), 'PDF placeholder\n');
		await Deno.writeTextFile(join(root, 'app.log'), 'log body\n');
		const rules = JSON.stringify([
			{ name: 'wildcard', paths: [root], extensions: ['*'] },
		]);
		const first = await poll(
			{ rules, max_files_per_poll: 100 },
			dataDir,
			homeDir,
		);
		assert.equal(first.upserts.length, 2);
		const byTitle = new Map(
			first.upserts.map((u) => [u.doc.title, u.doc]),
		);
		assert.equal(meta(byTitle.get('Wildcard mail')).parser, 'eml_mime');
		assert.equal(meta(byTitle.get('Wildcard mail')).extension, '.eml');
		assert.equal(meta(byTitle.get('app.log')).parser, 'plain_text');
		assert.ok(!byTitle.has('doc.pdf'));

		const second = await poll(
			{
				rules,
				max_files_per_poll: 100,
				skip_gety_native_extensions: false,
			},
			dataDir,
			homeDir,
			first.state,
		);
		assert.equal(second.upserts.length, 1);
		assert.equal(second.upserts[0].doc.title, 'doc.pdf');
		assert.equal(meta(second.upserts[0].doc).parser, 'plain_text');
	});
});

Deno.test('empty config loads silently and polls with zero updates', async () => {
	await withTempDir(async (dir) => {
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(homeDir, { recursive: true });
		const connector = new Harness();
		connector.setInput({
			config: { rules: '[]', roots: '', extensions: '' },
			dataDir,
			homeDir,
		});
		// Fresh install before any path is configured must not reject.
		connector.onLoad();
		const results = await connector.run();
		const summary = flattenUpdates(results);
		assert.equal(summary.updates.length, 0);
		assert.equal(summary.upserts.length, 0);
		assert.equal(summary.deletes.length, 0);
		assert.equal(summary.state?.cursor?.scannedCandidates, 0);
		assert.equal(summary.state?.cursor?.processedThisPoll, 0);

		// Blank legacy fields are the same silent standby state across polls.
		const second = await poll(
			{ rules: '', roots: '', extensions: '   ' },
			dataDir,
			homeDir,
			summary.state,
		);
		assert.equal(second.updates.length, 0);
		assert.equal(second.state?.cursor?.scannedCandidates, 0);
	});
});

Deno.test('clearing all rules tombstones previously indexed documents', async () => {
	await withTempDir(async (dir) => {
		const root = join(dir, 'files');
		const dataDir = join(dir, 'data');
		const homeDir = join(dir, 'home');
		await Deno.mkdir(root, { recursive: true });
		await Deno.mkdir(homeDir, { recursive: true });
		await Deno.writeTextFile(join(root, 'a.log'), 'alpha\n');
		await Deno.writeTextFile(join(root, 'b.log'), 'bravo\n');
		const rules = JSON.stringify([
			{ name: 'logs', paths: [root], extensions: ['.log'] },
		]);
		const first = await poll(
			{ rules, max_files_per_poll: 100 },
			dataDir,
			homeDir,
		);
		assert.equal(first.upserts.length, 2);
		const indexedIds = first.upserts.map((u) => u.doc.id);

		const cleared = await poll(
			{ rules: '[]', roots: '' },
			dataDir,
			homeDir,
			first.state,
		);
		assert.equal(cleared.upserts.length, 0);
		assert.equal(cleared.deletes.length, 2);
		assert.deepEqual(
			new Set(cleared.deletes.map((d) => d.id)),
			new Set(indexedIds),
		);
		assert.ok(cleared.state?.generation);
		assert.notEqual(cleared.state?.generation, first.state?.generation);

		// Acknowledged empty config is quiet and does not repeat tombstones.
		const acknowledged = await poll(
			{ rules: '[]', roots: '' },
			dataDir,
			homeDir,
			cleared.state,
		);
		assert.equal(acknowledged.updates.length, 0);

		// Re-entering rules after clearing starts a fresh index pass.
		const restored = await poll(
			{ rules, max_files_per_poll: 100 },
			dataDir,
			homeDir,
			acknowledged.state,
		);
		assert.equal(restored.upserts.length, 2);
		assert.equal(restored.deletes.length, 0);
	});
});

import assert from 'node:assert/strict';
import {
	cleanText,
	formatBytes,
	htmlToText,
	truncateText,
} from '../src/text.ts';
import {
	PLAIN_TEXT_VERSION,
	plainTextParser,
} from '../src/parsers/plain_text.ts';
import { type Candidate, readBoundedFile } from '../src/scanner.ts';
import { plainTextParser as parser } from '../src/parsers/index.ts';
import { GBK_ZHONGWEN, testMeta, withTempDir } from './helpers.ts';

Deno.test('plain_text decodes UTF-8, GB18030/GBK, strips controls and sets metadata', async () => {
	const bytes = new TextEncoder().encode(
		'第一行\r\nSecond\u0000 line\u0001 ok\t\n',
	);
	const meta = testMeta({
		fileName: 'app.log',
		extension: '.log',
		size: bytes.length,
		originalSize: bytes.length,
	});
	const result = await plainTextParser.parse(bytes, meta);
	assert.equal(result.title, 'app.log');
	assert.equal(result.contentFormat, 'plaintext');
	assert.equal(result.metadata.charset, 'utf-8');
	assert.ok(result.content.includes('第一行\nSecond line ok'));
	assert.ok(!result.content.includes('\u0000'));
	assert.equal(result.updatedAt, new Date(meta.mtimeMs).toISOString());

	const gbk = new Uint8Array([
		...GBK_ZHONGWEN,
		...new TextEncoder().encode(' ok'),
	]);
	const gbkResult = await plainTextParser.parse(
		gbk,
		testMeta({ fileName: 'gbk.log', extension: '.log' }),
	);
	assert.ok(gbkResult.content.includes('中文 ok'));
	assert.equal(gbkResult.metadata.charset, 'gb18030');
});

Deno.test('plain_text marks truncated input with head/tail notice and metadata', async () => {
	const result = await plainTextParser.parse(
		new TextEncoder().encode('HEAD\n...\nTAIL'),
		testMeta({
			truncated: true,
			originalSize: 10 * 1024 * 1024,
			maxFileSizeBytes: 1024,
		}),
	);
	assert.ok(result.content.startsWith('[文件超过单文件上限'));
	assert.ok(result.content.includes('HEAD'));
	assert.ok(result.content.includes('TAIL'));
	assert.equal(result.metadata.truncated, true);
	assert.equal(result.metadata.original_size, 10 * 1024 * 1024);
});

Deno.test('readBoundedFile streams head 70% + tail 30% for oversized file and never reads middle', async () => {
	await withTempDir(async (dir) => {
		const path = `${dir}/big.log`;
		const head = 'HEAD_MARKER_';
		const middle = 'x'.repeat(900) + 'MIDDLE_ONLY_MARKER_' + 'x'.repeat(2000);
		const tail = '_TAIL_MARKER';
		await Deno.writeTextFile(path, head + middle + tail);
		const candidate: Candidate = {
			filePath: path,
			normalizedPath: path,
			rootPath: dir,
			relativePath: 'big.log',
			fileName: 'big.log',
			extension: '.log',
			ruleName: 'logs',
			ruleIndex: 0,
			mtimeMs: 1,
			size: 0,
			maxFileSizeKb: 1,
			parser,
		};
		const bounded = await readBoundedFile(
			candidate,
			new AbortController().signal,
		);
		assert.equal(bounded.truncated, true);
		assert.ok(bounded.originalSize > 1024);
		assert.ok(bounded.maxFileSizeBytes === 1024);
		const text = new TextDecoder().decode(bounded.bytes);
		assert.ok(text.includes('HEAD_MARKER_'));
		assert.ok(text.includes('_TAIL_MARKER'));
		assert.ok(text.includes('TRUNCATED_BY_GETY_EXT_FILES'));
		assert.ok(!text.includes('MIDDLE_ONLY_MARKER'));
		// Bounded memory: head+tail (<= cap) plus the small ASCII marker.
		assert.ok(bounded.bytes.byteLength <= 1024 + 256);

		const result = await parser.parse(
			bounded.bytes,
			testMeta({
				filePath: path,
				normalizedPath: path,
				fileName: 'big.log',
				extension: '.log',
				truncated: bounded.truncated,
				originalSize: bounded.originalSize,
				maxFileSizeBytes: bounded.maxFileSizeBytes,
			}),
		);
		assert.equal(result.metadata.truncated, true);
		assert.ok(result.content.includes('TRUNCATED_BY_GETY_EXT_FILES'));
	});
});

Deno.test('readBoundedFile respects an AbortSignal', async () => {
	await withTempDir(async (dir) => {
		const path = `${dir}/a.log`;
		await Deno.writeTextFile(path, 'hello');
		const controller = new AbortController();
		controller.abort();
		const candidate: Candidate = {
			filePath: path,
			normalizedPath: path,
			rootPath: dir,
			relativePath: 'a.log',
			fileName: 'a.log',
			extension: '.log',
			ruleName: 'logs',
			ruleIndex: 0,
			mtimeMs: 1,
			size: 5,
			maxFileSizeKb: 1,
			parser,
		};
		await assert.rejects(() => readBoundedFile(candidate, controller.signal));
	});
});

Deno.test('htmlToText strips scripts/styles/tags and decodes entities', () => {
	const raw =
		'<html><head><title>x</title><style>.a{color:red}</style></head><body><h1>标题</h1><p>A &amp; B&nbsp;结束 &#39;ok&#39;</p><script>alert("secret-script")</script><div>下一行<br>换行</div></body></html>';
	const text = htmlToText(raw);
	assert.ok(text.includes('标题'));
	assert.ok(text.includes("A & B 结束 'ok'"));
	assert.ok(text.includes('下一行\n换行'));
	assert.ok(!text.includes('secret-script'));
	assert.ok(!text.includes('<'));
	assert.ok(!text.includes('color:red'));
});

Deno.test('cleanText/formatBytes/truncateText helpers', () => {
	assert.equal(cleanText('a\r\nb\u0000c\u0001'), 'a\nbc');
	assert.equal(formatBytes(0), '0 B');
	assert.equal(formatBytes(1024), '1.0 KB');
	assert.equal(truncateText('abc', 2).truncated, true);
	assert.equal(truncateText('abc', 3).text, 'abc');
	assert.equal(PLAIN_TEXT_VERSION, 1);
});

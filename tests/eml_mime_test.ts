import assert from 'node:assert/strict';
import {
	EML_MIME_VERSION,
	emlMimeParser,
	parseEmlBytes,
} from '../src/parsers/eml_mime.ts';
import { type Candidate, readBoundedFile } from '../src/scanner.ts';
import {
	base64FromBytes,
	base64FromText,
	GBK_ZHONGWEN,
	quotedPrintableText,
	testMeta,
	utf8Bytes,
	withTempDir,
} from './helpers.ts';

const CRLF = '\r\n';

function joinLines(lines: string[]): Uint8Array {
	return utf8Bytes(lines.join(CRLF));
}

Deno.test('eml_mime parses nested multipart, RFC2047 GBK subject, GBK base64, QP HTML and attachments without Base64 leakage', async () => {
	const subject = `=?GBK?B?${base64FromBytes(GBK_ZHONGWEN)}?=`;
	const fromName = `=?UTF-8?B?${base64FromText('张三')}?=`;
	const attachmentName = `=?UTF-8?B?${base64FromText('合同扫描件.pdf')}?=`;
	// GBK bytes for "中文 正文内容" (D6D0 CEC4 20 D5FD CEC4 C4DA C8DD).
	const gbkPlain = base64FromBytes(
		new Uint8Array([
			...GBK_ZHONGWEN,
			0x20,
			0xd5,
			0xfd,
			0xce,
			0xc4,
			0xc4,
			0xda,
			0xc8,
			0xdd,
		]),
	);
	const htmlBody =
		'<html><body><p>HTML 备用正文</p><script>secret-script()</script><style>.x{color:red}</style><p>A &amp; B</p></body></html>';
	const pdfBytes = utf8Bytes(
		'%PDF-1.4\nSECRET_ATTACHMENT_MARKER_XYZ\n' + 'A'.repeat(1000),
	);
	const message = joinLines([
		`Subject: ${subject}`,
		`From: ${fromName} <alice@example.com>`,
		'To: bob@example.com',
		'Cc: carol@example.com',
		'Date: Mon, 20 Dec 2026 12:34:56 +0800',
		'Message-ID: <msg-1@example.com>',
		'MIME-Version: 1.0',
		'Content-Type: multipart/mixed; boundary="outer"',
		'',
		'--outer',
		'Content-Type: multipart/alternative; boundary="inner"',
		'',
		'--inner',
		'Content-Type: text/plain; charset=GBK',
		'Content-Transfer-Encoding: base64',
		'',
		gbkPlain,
		'--inner',
		'Content-Type: text/html; charset=UTF-8',
		'Content-Transfer-Encoding: quoted-printable',
		'',
		quotedPrintableText(htmlBody),
		'--inner--',
		'',
		'--outer',
		`Content-Type: application/pdf; name="${attachmentName}"`,
		`Content-Disposition: attachment; filename="${attachmentName}"`,
		'Content-Transfer-Encoding: base64',
		'',
		base64FromBytes(pdfBytes),
		'--outer',
		'Content-Type: text/plain; charset=UTF-8',
		"Content-Disposition: attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87.txt",
		'Content-Transfer-Encoding: base64',
		'',
		base64FromText('SECOND_SECRET_ATTACHMENT_MARKER'),
		'--outer--',
		'',
	]);
	const meta = testMeta({
		size: message.byteLength,
		originalSize: message.byteLength,
	});
	const parsed = await emlMimeParser.parse(message, meta);
	assert.equal(parsed.title, '中文');
	assert.equal(parsed.contentFormat, 'markdown');
	assert.equal(parsed.metadata.from, '张三 <alice@example.com>');
	assert.equal(parsed.metadata.to, 'bob@example.com');
	assert.equal(parsed.metadata.cc, 'carol@example.com');
	assert.equal(parsed.metadata.message_id, '<msg-1@example.com>');
	assert.equal(parsed.metadata.body_source, 'text/plain');
	assert.equal(parsed.metadata.attachment_count, 2);
	assert.ok(String(parsed.metadata.attachments).includes('合同扫描件.pdf'));
	assert.ok(String(parsed.metadata.attachments).includes('中文.txt'));
	assert.ok(parsed.content.includes('中文 正文内容'));
	assert.ok(parsed.content.includes('- 主题：中文'));
	assert.ok(parsed.content.includes('附件（2 个）'));
	assert.equal(parsed.updatedAt, '2026-12-20T04:34:56.000Z');
	// Attachment raw bytes / Base64 must never leak into the indexed document.
	const serialized = parsed.content + JSON.stringify(parsed.metadata);
	assert.ok(!serialized.includes('SECRET_ATTACHMENT_MARKER_XYZ'));
	assert.ok(!serialized.includes('SECOND_SECRET_ATTACHMENT_MARKER'));
	assert.ok(!serialized.includes('JVBERi'));
	assert.ok(!/[A-Za-z0-9+/]{120,}/.test(serialized));
	// Plain part is preferred over the alternative HTML part.
	assert.ok(!parsed.content.includes('HTML 备用正文'));
	assert.ok(!parsed.content.includes('secret-script'));
});

Deno.test('eml_mime extracts and cleans HTML-only bodies, QP soft breaks, and ISO-8859-1', async () => {
	const htmlMessage = joinLines([
		// Two adjacent RFC 2047 words: whitespace between them must be dropped.
		'Subject: =?GBK?Q?=D6=D0?= =?GBK?Q?=CE=C4?=',
		'From: sender@example.com',
		'MIME-Version: 1.0',
		'Content-Type: text/html; charset=UTF-8',
		'Content-Transfer-Encoding: quoted-printable',
		'',
		quotedPrintableText(
			'<h1>标题</h1><p>A &amp; B&nbsp;结束</p><script>evil()</script><style>.x{display:none}</style><div>下一行<br>换行</div>',
		),
	]);
	const htmlParsed = await parseEmlBytes(
		htmlMessage,
		testMeta({ fileName: 'html.eml', size: htmlMessage.byteLength }),
	);
	assert.equal(htmlParsed.title, '中文');
	assert.equal(htmlParsed.metadata.body_source, 'text/html');
	assert.ok(htmlParsed.content.includes('标题'));
	assert.ok(htmlParsed.content.includes('A & B 结束'));
	assert.ok(htmlParsed.content.includes('下一行\n换行'));
	assert.ok(!htmlParsed.content.includes('evil()'));
	assert.ok(!htmlParsed.content.includes('<div>'));
	assert.ok(!htmlParsed.content.includes('display:none'));

	const latin1Message = new Uint8Array([
		...utf8Bytes(
			'Subject: =?ISO-8859-1?Q?Caf=E9?=\r\nFrom: x@example.com\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=ISO-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n',
		),
		0x63,
		0x61,
		0x66,
		0xe9,
		0x3d,
		0x0d,
		0x0a,
		0x20,
		0x61,
		0x75,
		0x20,
		0x6c,
		0x61,
		0x69,
		0x74,
	]);
	const latinParsed = await parseEmlBytes(
		latin1Message,
		testMeta({ fileName: 'latin.eml' }),
	);
	assert.ok(latinParsed.content.includes('café au lait'));
	assert.equal(latinParsed.title, 'Café');
	assert.equal(latinParsed.metadata.body_source, 'text/plain');

	// Invalid/missing Date falls back to file mtime.
	const fallback = await parseEmlBytes(
		utf8Bytes('From: a@b.com\r\nSubject: no date\r\n\r\nhello'),
		testMeta({ fileName: 'nodate.eml', mtimeMs: 1700000000000 }),
	);
	assert.equal(fallback.updatedAt, new Date(1700000000000).toISOString());
	assert.equal(fallback.title, 'no date');
});

Deno.test('eml_mime handles truncated input safely and AbortSignal cancellation', async () => {
	const big = joinLines([
		'Subject: 大邮件',
		'From: a@example.com',
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=UTF-8',
		'Content-Transfer-Encoding: base64',
		'',
		base64FromText('正文内容 '.repeat(5000)),
	]);
	const parsed = await parseEmlBytes(
		big.subarray(0, 256),
		testMeta({
			fileName: 'truncated.eml',
			truncated: true,
			originalSize: big.byteLength,
			maxFileSizeBytes: 1024,
		}),
	);
	assert.equal(parsed.metadata.truncated, true);
	assert.ok(parsed.content.includes('仅解析头部摘录（不读取尾部附件区）'));
	assert.equal(parsed.metadata.body_source, 'text/plain');
	assert.ok(
		!/[A-Za-z0-9+/]{120,}/.test(
			parsed.content + JSON.stringify(parsed.metadata),
		),
	);

	const controller = new AbortController();
	controller.abort();
	await assert.rejects(async () =>
		await emlMimeParser.parse(
			utf8Bytes('Subject: x\r\n\r\nbody'),
			testMeta({ signal: controller.signal }),
		)
	);
	assert.equal(EML_MIME_VERSION, 2);
});

Deno.test('eml_mime cleans HTML sent as text/plain, strips data: Base64 URIs and folds residual Base64 runs', async () => {
	const fakeJpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/' + 'A'.repeat(4000);
	const htmlInPlain = joinLines([
		'Subject: inline data uri',
		'From: info@example.com',
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=UTF-8',
		'Content-Transfer-Encoding: 8bit',
		'',
		'<html><body><p>可见正文 HTML-in-plain</p>',
		`<img src="data:image/jpeg;base64,${fakeJpeg}" alt="pic">`,
		'<p>第二段 A &amp; B</p></body></html>',
	]);
	const parsed = await parseEmlBytes(
		htmlInPlain,
		testMeta({ fileName: 'inline.eml', size: htmlInPlain.byteLength }),
	);
	assert.equal(parsed.metadata.body_source, 'text/plain');
	assert.ok(parsed.content.includes('可见正文 HTML-in-plain'));
	assert.ok(parsed.content.includes('第二段 A & B'));
	assert.ok(!parsed.content.includes('data:image'));
	assert.ok(!parsed.content.includes('<img'));
	assert.ok(!parsed.content.includes('<p>'));
	assert.ok(
		!/[A-Za-z0-9+/]{120,}/.test(
			parsed.content + JSON.stringify(parsed.metadata),
		),
	);

	// A long raw Base64 run without a data: label is collapsed by the final guard.
	const rawBase64 = joinLines([
		'Subject: raw base64',
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=UTF-8',
		'',
		`before ${'Q'.repeat(600)} after`,
	]);
	const rawParsed = await parseEmlBytes(
		rawBase64,
		testMeta({ fileName: 'raw.eml', size: rawBase64.byteLength }),
	);
	assert.ok(rawParsed.content.includes('before'));
	assert.ok(rawParsed.content.includes('after'));
	assert.ok(rawParsed.content.includes('[base64-omitted]'));
	assert.ok(!/[A-Za-z0-9+/]{120,}/.test(rawParsed.content));
});

Deno.test('readBoundedFile reads only the head for eml_mime (head_only truncateMode)', async () => {
	await withTempDir(async (dir) => {
		const path = `${dir}/big.eml`;
		const headMarker = 'HEAD_ONLY_MARKER_';
		const tailMarker = 'TAIL_SECRET_ATTACHMENT_';
		const body = headMarker + 'H'.repeat(1500) + tailMarker + 'T'.repeat(500);
		await Deno.writeTextFile(path, body);
		const candidate: Candidate = {
			filePath: path,
			normalizedPath: path,
			rootPath: dir,
			relativePath: 'big.eml',
			fileName: 'big.eml',
			extension: '.eml',
			ruleName: 'emails',
			ruleIndex: 0,
			mtimeMs: 1,
			size: body.length,
			maxFileSizeKb: 1,
			parser: emlMimeParser,
		};
		const bounded = await readBoundedFile(
			candidate,
			new AbortController().signal,
		);
		assert.equal(bounded.truncated, true);
		assert.equal(bounded.bytes.byteLength, 1024);
		const text = new TextDecoder().decode(bounded.bytes);
		assert.ok(text.includes(headMarker));
		assert.ok(!text.includes(tailMarker));
		assert.ok(!text.includes('TRUNCATED_BY_GETY_EXT_FILES'));
	});
});

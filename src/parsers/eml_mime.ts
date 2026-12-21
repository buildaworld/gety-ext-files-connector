/**
 * Pure in-memory RFC 822 / MIME parser for `.eml` files.
 *
 * No attachment is ever written to disk. Text/plain and text/html bodies are
 * decoded (Base64 / Quoted-Printable + UTF-8/GBK/GB2312/GB18030/ISO-8859-1),
 * HTML is stripped to readable text, and attachments are reported by filename,
 * MIME type and estimated decoded size only — raw Base64 never enters content.
 */

import {
	type FileParser,
	type ParsedFile,
	type ParserMeta,
	type ParserSource,
	sourceToBytes,
	throwIfAborted,
} from './mod.ts';
import {
	cleanText,
	collapseLongBase64,
	decodeBytes,
	formatBytes,
	htmlToText,
	looksLikeHtml,
	stripInlineDataUris,
} from '../text.ts';

export const EML_MIME_VERSION = 2;
const MAX_MIME_DEPTH = 12;

// ---------------------------------------------------------------------------
// Byte / encoding helpers
// ---------------------------------------------------------------------------

function latin1String(bytes: Uint8Array): string {
	const chunk = 0x8000;
	let out = '';
	for (let i = 0; i < bytes.length; i += chunk) {
		out += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return out;
}

function bytesFromLatin1(text: string): Uint8Array {
	const out = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i += 1) {
		out[i] = text.charCodeAt(i) & 0xff;
	}
	return out;
}

const B64 = new Int16Array(256).fill(-1);
const B64_ALPHABET =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
for (let i = 0; i < B64_ALPHABET.length; i += 1) {
	B64[B64_ALPHABET.charCodeAt(i)] = i;
}

function decodeBase64Bytes(input: string | Uint8Array): Uint8Array {
	const bytes = typeof input === 'string' ? bytesFromLatin1(input) : input;
	const out = new Uint8Array(Math.ceil((bytes.length * 3) / 4) + 3);
	let written = 0;
	let buffer = 0;
	let bits = 0;
	for (let i = 0; i < bytes.length; i += 1) {
		const b = bytes[i];
		if (b === 0x3d) continue; // '=' padding
		const value = B64[b];
		if (value < 0) continue; // whitespace/invalid chars are ignored
		buffer = ((buffer << 6) | value) & 0xffffff;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[written++] = (buffer >> bits) & 0xff;
		}
	}
	return out.subarray(0, written);
}

function decodeQuotedPrintable(input: Uint8Array): Uint8Array {
	const out = new Uint8Array(input.length);
	let written = 0;
	const hex = (b: number): number => {
		if (b >= 0x30 && b <= 0x39) return b - 0x30;
		if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
		if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
		return -1;
	};
	for (let i = 0; i < input.length; i += 1) {
		const b = input[i];
		if (b !== 0x3d) {
			out[written++] = b;
			continue;
		}
		// Soft line break = CRLF or LF
		if (input[i + 1] === 0x0d && input[i + 2] === 0x0a) {
			i += 2;
			continue;
		}
		if (input[i + 1] === 0x0a) {
			i += 1;
			continue;
		}
		const hi = hex(input[i + 1] ?? 0);
		const lo = hex(input[i + 2] ?? 0);
		if (hi >= 0 && lo >= 0) {
			out[written++] = (hi << 4) | lo;
			i += 2;
		} else {
			out[written++] = b;
		}
	}
	return out.subarray(0, written);
}

function estimateDecodedSize(body: Uint8Array, encoding: string): number {
	if (encoding === 'base64') {
		let dataChars = 0;
		let padding = 0;
		for (const b of body) {
			if (b === 0x3d) padding += 1;
			else if (B64[b] >= 0) dataChars += 1;
		}
		return Math.max(0, Math.floor((dataChars * 3) / 4) - padding);
	}
	if (encoding === 'quoted-printable') {
		let size = 0;
		for (let i = 0; i < body.length; i += 1) {
			const b = body[i];
			if (b !== 0x3d) {
				size += 1;
				continue;
			}
			if (body[i + 1] === 0x0d && body[i + 2] === 0x0a) {
				i += 2;
			} else if (body[i + 1] === 0x0a) {
				i += 1;
			} else {
				size += 1;
				i += 2;
			}
		}
		return size;
	}
	return body.length;
}

function decodeTransfer(body: Uint8Array, encoding: string): Uint8Array {
	const enc = encoding.trim().toLowerCase();
	if (enc === 'base64') return decodeBase64Bytes(body);
	if (enc === 'quoted-printable') return decodeQuotedPrintable(body);
	return body;
}

// ---------------------------------------------------------------------------
// Headers and RFC 2047 encoded words
// ---------------------------------------------------------------------------

function splitHeaderBody(bytes: Uint8Array): {
	header: Uint8Array;
	body: Uint8Array;
} {
	for (let i = 0; i + 1 < bytes.length; i += 1) {
		if (bytes[i] === 0x0a && bytes[i + 1] === 0x0a) {
			return {
				header: bytes.subarray(0, i),
				body: bytes.subarray(i + 2),
			};
		}
		if (
			bytes[i] === 0x0d && bytes[i + 1] === 0x0d &&
			i + 2 < bytes.length && bytes[i + 2] === 0x0a
		) {
			return {
				header: bytes.subarray(0, i),
				body: bytes.subarray(i + 3),
			};
		}
		if (
			i + 3 < bytes.length &&
			bytes[i] === 0x0d && bytes[i + 1] === 0x0a &&
			bytes[i + 2] === 0x0d && bytes[i + 3] === 0x0a
		) {
			return {
				header: bytes.subarray(0, i),
				body: bytes.subarray(i + 4),
			};
		}
	}
	return { header: bytes, body: new Uint8Array(0) };
}

function decodeEncodedWord(
	charset: string,
	encoding: string,
	text: string,
): string | null {
	try {
		let bytes: Uint8Array;
		if (encoding.toLowerCase() === 'b') {
			bytes = decodeBase64Bytes(text);
		} else {
			// RFC 2047 Q encoding: '_' is space; '=HH' is one byte.
			const withPlus = text.replace(/_/g, ' ');
			const out = new Uint8Array(withPlus.length);
			let written = 0;
			for (let i = 0; i < withPlus.length; i += 1) {
				if (withPlus[i] === '=' && i + 2 < withPlus.length) {
					const h = parseInt(withPlus.slice(i + 1, i + 3), 16);
					if (Number.isFinite(h)) {
						out[written++] = h;
						i += 2;
						continue;
					}
				}
				out[written++] = withPlus.charCodeAt(i) & 0xff;
			}
			bytes = out.subarray(0, written);
		}
		return decodeBytes(bytes, charset).text;
	} catch {
		return null;
	}
}

function decodeEncodedWords(value: string): string {
	if (!value.includes('=?')) return value;
	const pattern = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;
	const pieces: { raw: string; decoded: string | null }[] = [];
	let last = 0;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(value)) !== null) {
		if (match.index > last) {
			pieces.push({ raw: value.slice(last, match.index), decoded: null });
		}
		pieces.push({
			raw: match[0],
			decoded: decodeEncodedWord(match[1], match[2], match[3]),
		});
		last = match.index + match[0].length;
	}
	if (last < value.length) {
		pieces.push({ raw: value.slice(last), decoded: null });
	}
	let out = '';
	for (let i = 0; i < pieces.length; i += 1) {
		const piece = pieces[i];
		if (piece.decoded != null) {
			out += piece.decoded;
			continue;
		}
		const prev = pieces[i - 1];
		const next = pieces[i + 1];
		// RFC 2047: linear whitespace between two adjacent encoded words is
		// ignored. Whitespace next to plain text (or around a failed word) stays.
		if (
			/^[ \t\r\n]+$/.test(piece.raw) && prev?.decoded != null &&
			next?.decoded != null
		) {
			continue;
		}
		out += piece.raw;
	}
	return out;
}

function parseHeaderBlock(headerBytes: Uint8Array): Record<string, string[]> {
	const text = decodeBytes(headerBytes).text.replace(/\r\n?/g, '\n');
	const headers: Record<string, string[]> = {};
	let currentKey: string | null = null;
	let currentValue = '';
	const commit = () => {
		if (currentKey == null) return;
		const key = currentKey.toLowerCase();
		if (!headers[key]) headers[key] = [];
		headers[key].push(decodeEncodedWords(currentValue.trim()));
		currentKey = null;
		currentValue = '';
	};
	for (const line of text.split('\n')) {
		if (/^[ \t]/.test(line)) {
			if (currentKey != null) currentValue += ' ' + line.trim();
			continue;
		}
		commit();
		const colon = line.indexOf(':');
		if (colon <= 0) continue;
		currentKey = line.slice(0, colon).trim();
		currentValue = line.slice(colon + 1).trim();
	}
	commit();
	return headers;
}

function firstHeader(headers: Record<string, string[]>, name: string): string {
	return headers[name.toLowerCase()]?.[0] ?? '';
}

type HeaderParams = {
	main: string;
	params: Record<string, string>;
};

function parseHeaderParams(value: string): HeaderParams {
	const parts: string[] = [];
	let current = '';
	let quote = false;
	let escape = false;
	for (const ch of value) {
		if (quote) {
			current += ch;
			if (escape) escape = false;
			else if (ch === '\\') escape = true;
			else if (ch === '"') quote = false;
			continue;
		}
		if (ch === '"') {
			quote = true;
			current += ch;
		} else if (ch === ';') {
			parts.push(current);
			current = '';
		} else {
			current += ch;
		}
	}
	parts.push(current);
	const main = (parts.shift() ?? '').trim().toLowerCase();
	const params: Record<string, string> = {};
	for (const part of parts) {
		const eq = part.indexOf('=');
		if (eq <= 0) continue;
		const key = part.slice(0, eq).trim().toLowerCase();
		let val = part.slice(eq + 1).trim();
		if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
			val = val.slice(1, -1).replace(/\\(.)/g, '$1');
		}
		params[key] = val;
	}
	// RFC 2231 filename*/name* wins when present.
	const extendedName = params['filename*'] ?? params['name*'];
	if (extendedName) {
		const m = /^([^']*)'[^']*'(.*)$/.exec(extendedName);
		if (m) {
			try {
				const percent = m[2].replace(
					/%([0-9a-fA-F]{2})/g,
					(_, h) => String.fromCharCode(parseInt(h, 16)),
				);
				params.filename = decodeBytes(
					Uint8Array.from(percent, (c) => c.charCodeAt(0)),
					m[1] || 'utf-8',
				).text;
			} catch {
				params.filename = extendedName;
			}
		}
	}
	for (const key of ['filename', 'name']) {
		if (params[key]?.includes('=?')) {
			params[key] = decodeEncodedWords(params[key]);
		}
	}
	return { main, params };
}

// ---------------------------------------------------------------------------
// MIME tree walking
// ---------------------------------------------------------------------------

type MimePart = {
	headers: Record<string, string[]>;
	contentType: string;
	params: Record<string, string>;
	disposition: string;
	filename: string | null;
	encoding: string;
	body: Uint8Array | null;
	children: MimePart[];
};

type AttachmentInfo = {
	filename: string;
	mime: string;
	size: number;
	sourcePart: number;
};

function splitMultipartBody(
	body: Uint8Array,
	boundary: string,
	signal: AbortSignal,
): Uint8Array[] {
	const text = latin1String(body);
	const lines = text.split(/(?<=\n)/);
	const delimiter = `--${boundary}`;
	const closing = `${delimiter}--`;
	const parts: Uint8Array[] = [];
	let current: string[] | null = null;
	let found = false;
	let count = 0;
	for (const line of lines) {
		if ((count += 1) % 1000 === 0) throwIfAborted(signal);
		const stripped = line.replace(/\r?\n$/, '').replace(/[ \t]+$/, '');
		if (stripped === delimiter || stripped === closing) {
			found = true;
			if (current != null) parts.push(bytesFromLatin1(current.join('')));
			current = stripped === closing ? null : [];
			if (stripped === closing) break;
			continue;
		}
		if (current != null) current.push(line);
	}
	if (found && current != null && current.length > 0) {
		// Truncated body without closing boundary: keep what is readable.
		parts.push(bytesFromLatin1(current.join('')));
	}
	return parts;
}

function parseMimeEntity(
	bytes: Uint8Array,
	timeoutSignal: AbortSignal,
	depth = 0,
): MimePart {
	throwIfAborted(timeoutSignal);
	const { header, body } = splitHeaderBody(bytes);
	const headers = parseHeaderBlock(header);
	const ct = parseHeaderParams(
		firstHeader(headers, 'content-type') || 'text/plain',
	);
	const dispositionRaw = firstHeader(headers, 'content-disposition');
	const cd = dispositionRaw
		? parseHeaderParams(dispositionRaw)
		: { main: '', params: {} as Record<string, string> };
	const contentType = ct.main.includes('/') ? ct.main : 'text/plain';
	const filename = cd.params.filename ?? ct.params.name ?? null;
	const part: MimePart = {
		headers,
		contentType,
		params: ct.params,
		disposition: cd.main,
		filename,
		encoding: (firstHeader(headers, 'content-transfer-encoding') || '7bit')
			.toLowerCase(),
		body,
		children: [],
	};
	if (
		contentType.startsWith('multipart/') && ct.params.boundary &&
		depth < MAX_MIME_DEPTH
	) {
		const chunks = splitMultipartBody(body, ct.params.boundary, timeoutSignal);
		part.children = chunks.map((chunk) =>
			parseMimeEntity(chunk, timeoutSignal, depth + 1)
		);
		part.body = null;
	}
	return part;
}

function collectMime(
	part: MimePart,
	state: {
		plain: string[];
		html: string[];
		attachments: AttachmentInfo[];
		partIndex: number;
	},
	signal: AbortSignal,
): void {
	throwIfAborted(signal);
	state.partIndex += 1;
	if (part.children.length > 0) {
		for (const child of part.children) collectMime(child, state, signal);
		return;
	}
	const body = part.body ?? new Uint8Array(0);
	const isText = part.contentType === 'text/plain' ||
		part.contentType === 'text/html';
	const isAttachment = part.disposition === 'attachment' ||
		part.filename != null;
	if (isAttachment) {
		state.attachments.push({
			filename: part.filename ||
				`attachment-${state.partIndex}.${
					part.contentType.split('/')[1] || 'bin'
				}`,
			mime: part.contentType,
			size: estimateDecodedSize(body, part.encoding),
			sourcePart: state.partIndex,
		});
		return;
	}
	if (!isText) return;
	const decodedBytes = decodeTransfer(body, part.encoding);
	const charset = part.params.charset;
	const decoded = decodeBytes(decodedBytes, charset).text;
	if (part.contentType === 'text/html') {
		const cleaned = htmlToText(decoded);
		if (cleaned !== '') state.html.push(cleaned);
	} else {
		// Some mailing lists put a full HTML document (often with inline
		// data:image/...;base64 images) into a text/plain part. Clean it as HTML
		// when obvious markup is present; plain logs/notes with a lone `<a>` or
		// angle bracket stay on the plain-text path.
		const cleaned = looksLikeHtml(decoded)
			? htmlToText(decoded)
			: cleanText(stripInlineDataUris(decoded));
		if (cleaned !== '') state.plain.push(cleaned);
	}
}

export function parseEmlBytes(
	bytes: Uint8Array,
	meta: ParserMeta,
): ParsedFile {
	throwIfAborted(meta.signal);
	const root = parseMimeEntity(bytes, meta.signal, 0);
	const state = {
		plain: [] as string[],
		html: [] as string[],
		attachments: [] as AttachmentInfo[],
		partIndex: 0,
	};
	collectMime(root, state, meta.signal);

	const cleanHeader = (name: string): string =>
		cleanText(
			collapseLongBase64(stripInlineDataUris(firstHeader(root.headers, name))),
		);
	const subject = cleanHeader('subject');
	const from = cleanHeader('from');
	const to = cleanHeader('to');
	const cc = cleanHeader('cc');
	const dateRaw = cleanHeader('date');
	const messageId = cleanHeader('message-id');

	let body = '';
	let bodySource = 'none';
	if (state.plain.length > 0) {
		body = state.plain.join('\n\n');
		bodySource = 'text/plain';
	} else if (state.html.length > 0) {
		body = state.html.join('\n\n');
		bodySource = 'text/html';
	}
	// Final guard before output: no residual long Base64 run may reach content.
	body = collapseLongBase64(stripInlineDataUris(body));
	const notice = meta.truncated
		? `[邮件文件超过单文件上限 ${
			formatBytes(meta.maxFileSizeBytes)
		}，仅解析头部摘录（不读取尾部附件区）；原大小 ${
			formatBytes(meta.originalSize)
		}，正文或附件可能不完整]\n\n`
		: '';
	const title = subject || meta.fileName;
	const attachmentLines = state.attachments.map(
		(a) =>
			`  - ${
				collapseLongBase64(stripInlineDataUris(a.filename))
			}（${a.mime}，约 ${formatBytes(a.size)}）`,
	);
	const attachmentSummary = state.attachments
		.map(
			(a) =>
				`${collapseLongBase64(stripInlineDataUris(a.filename))} (${a.mime}, ${
					formatBytes(a.size)
				})`,
		)
		.join('; ');
	const md: string[] = [`# ${title}`];
	const headerLines: string[] = [];
	if (subject) headerLines.push(`- 主题：${subject}`);
	if (from) headerLines.push(`- 发件人：${from}`);
	if (to) headerLines.push(`- 收件人：${to}`);
	if (cc) headerLines.push(`- 抄送：${cc}`);
	if (dateRaw) headerLines.push(`- 日期：${dateRaw}`);
	if (messageId) headerLines.push(`- Message-ID：${messageId}`);
	if (attachmentLines.length > 0) {
		headerLines.push(`- 附件（${attachmentLines.length} 个）：`);
		headerLines.push(...attachmentLines);
	}
	md.push(
		...headerLines,
		'',
		'---',
		'',
		notice + (body || '（未找到可读正文）'),
	);
	const parsedDate = dateRaw ? new Date(dateRaw) : null;
	const updatedAt = parsedDate && !Number.isNaN(parsedDate.getTime())
		? parsedDate.toISOString()
		: new Date(meta.mtimeMs).toISOString();
	return {
		title,
		content: md.join('\n'),
		contentFormat: 'markdown',
		updatedAt,
		metadata: {
			subject,
			from,
			to,
			cc,
			date: dateRaw,
			message_id: messageId,
			attachments: attachmentSummary,
			attachment_count: state.attachments.length,
			body_source: bodySource,
			parser: 'eml_mime',
			truncated: meta.truncated,
			original_size: meta.originalSize,
		},
	};
}

export const emlMimeParser: FileParser = {
	id: 'eml_mime',
	version: EML_MIME_VERSION,
	extensions: ['.eml'],
	// Emails are head-centric; tail bytes are usually binary attachments. Reading
	// head only also prevents tail Base64 from being stitched onto a text part
	// that was cut mid-stream by the size cap.
	truncateMode: 'head_only',
	async parse(source: ParserSource, meta: ParserMeta): Promise<ParsedFile> {
		const bytes = await sourceToBytes(source, meta.signal);
		throwIfAborted(meta.signal);
		return parseEmlBytes(bytes, meta);
	},
};

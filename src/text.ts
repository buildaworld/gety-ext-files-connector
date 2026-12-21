/** Tolerant charset decoding, text cleanup, and HTML-to-text conversion. */

const CHARSET_ALIASES: Record<string, string> = {
	'utf8': 'utf-8',
	'utf-8': 'utf-8',
	'unicode-1-1-utf-8': 'utf-8',
	'gb2312': 'gb18030',
	'gbk': 'gb18030',
	'gb18030': 'gb18030',
	'x-gbk': 'gb18030',
	'cp936': 'gb18030',
	'gb_2312-80': 'gb18030',
	'iso-8859-1': 'iso-8859-1',
	'latin1': 'iso-8859-1',
	'latin-1': 'iso-8859-1',
	'us-ascii': 'iso-8859-1',
	'ascii': 'iso-8859-1',
	'windows-1252': 'windows-1252',
	'cp1252': 'windows-1252',
	'big5': 'big5',
	'utf-16le': 'utf-16le',
	'utf-16be': 'utf-16be',
};

export function normalizeCharset(label: string | undefined): string | null {
	if (!label) return null;
	const cleaned = label.trim().replace(/^["']|["']$/g, '').toLowerCase();
	if (cleaned === '') return null;
	return CHARSET_ALIASES[cleaned] ?? cleaned;
}

function tryDecode(
	bytes: Uint8Array,
	label: string,
	fatal: boolean,
): string | null {
	try {
		return new TextDecoder(label, { fatal }).decode(bytes);
	} catch {
		return null;
	}
}

/**
 * Decode known declared charset first; if that fails (mail clients lie) try
 * UTF-8, GB18030 (contains GBK/GB2312), then windows-1252/latin1.
 */
export function decodeBytes(
	bytes: Uint8Array,
	charset?: string,
): { text: string; charset: string } {
	// Byte order marks win over declared labels.
	if (
		bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb &&
		bytes[2] === 0xbf
	) {
		return {
			text: new TextDecoder('utf-8').decode(bytes.subarray(3)),
			charset: 'utf-8',
		};
	}
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
		return {
			text: new TextDecoder('utf-16le').decode(bytes.subarray(2)),
			charset: 'utf-16le',
		};
	}
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
		return {
			text: new TextDecoder('utf-16be').decode(bytes.subarray(2)),
			charset: 'utf-16be',
		};
	}
	const declared = normalizeCharset(charset);
	const attempts: string[] = [];
	if (declared) attempts.push(declared);
	for (const fallback of ['utf-8', 'gb18030', 'windows-1252']) {
		if (!attempts.includes(fallback)) attempts.push(fallback);
	}
	for (const label of attempts) {
		const fatal = label !== 'windows-1252';
		const text = tryDecode(bytes, label, fatal);
		if (text != null) return { text, charset: label };
	}
	// Last resort: lossy utf-8.
	return { text: new TextDecoder('utf-8').decode(bytes), charset: 'utf-8' };
}

export function decodePlainText(
	bytes: Uint8Array,
): { text: string; charset: string } {
	const result = decodeBytes(bytes);
	return { text: cleanText(result.text), charset: result.charset };
}

/** Normalize newlines and strip control characters while preserving readability. */
export function cleanText(input: string): string {
	let text = input.replace(/\r\n?/g, '\n');
	// deno-lint-ignore no-control-regex
	text = text.replace(/\u0000/g, '');
	// Keep tab/newline; drop other C0 and DEL control chars.
	// deno-lint-ignore no-control-regex
	text = text.replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
	text = text.replace(/[ \t]+\n/g, '\n');
	text = text.replace(/\n{4,}/g, '\n\n\n');
	return text.trim();
}

const BLOCK_CLOSE_RE =
	/<\/(?:p|div|section|article|header|footer|main|aside|nav|blockquote|pre|table|tr|h[1-6]|ul|ol|dl|dt|dd|form|fieldset)\s*>/gi;
const BLOCK_OPEN_RE =
	/<(?:br|hr|p|div|section|article|header|footer|main|aside|nav|blockquote|pre|table|tr|h[1-6]|ul|ol|dl|dt|dd|form|fieldset)\b[^>]*>/gi;

function decodeHtmlEntities(text: string): string {
	const named: Record<string, string> = {
		nbsp: ' ',
		amp: '&',
		lt: '<',
		gt: '>',
		quot: '"',
		apos: "'",
		mdash: '—',
		ndash: '–',
		hellip: '…',
		copy: '©',
		reg: '®',
		trade: '™',
	};
	return text.replace(
		/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi,
		(match, body: string) => {
			const key = body.toLowerCase();
			if (key.startsWith('#x')) {
				const code = parseInt(body.slice(2), 16);
				if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
					return String.fromCodePoint(code);
				}
				return match;
			}
			if (key.startsWith('#')) {
				const code = parseInt(body.slice(1), 10);
				if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
					return String.fromCodePoint(code);
				}
				return match;
			}
			return named[key] ?? match;
		},
	);
}

/**
 * Replace inline `data:<mime>;base64,...` payloads with a short marker. Real
 * emails sometimes put an entire HTML document plus megabytes of embedded
 * JPEG/PNG Base64 into a `text/plain` part; keeping that payload would flood
 * the indexed document with binary gibberish.
 */
export function stripInlineDataUris(text: string): string {
	return text.replace(
		/data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.=+-]+)*;base64,[A-Za-z0-9+/=\s]+/gi,
		'[inline-data-omitted]',
	);
}

/**
 * Final safety net: fold any residual contiguous Base64-like run of 256+
 * chars (for example a payload whose label was cut by file-size truncation)
 * so no raw binary Base64 reaches the index.
 */
export function collapseLongBase64(text: string): string {
	return text.replace(
		/(?<![/:._-])[A-Za-z0-9+/]{256,}={0,2}/g,
		'[base64-omitted]',
	);
}

/** Detect obvious HTML markup, including HTML sent in a text/plain part. */
export function looksLikeHtml(text: string): boolean {
	if (/<!doctype\s+html\b|<html[\s>]|<body[\s>]|<img\b/i.test(text)) {
		return true;
	}
	const pairRe =
		/<(p|div|table|tr|td|ul|ol|li|h[1-6]|blockquote|section|article|span)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
	let pairs = 0;
	while (pairRe.exec(text) !== null) {
		pairs += 1;
		if (pairs >= 2) return true;
	}
	return false;
}

/** Strip scripts/styles/markup and decode entities into clean readable text. */
export function htmlToText(html: string): string {
	let text = stripInlineDataUris(html);
	text = text.replace(/<!--[\s\S]*?-->/g, ' ');
	text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ');
	text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ');
	text = text.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' ');
	text = text.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, ' ');
	text = text.replace(/<template\b[^>]*>[\s\S]*?<\/template\s*>/gi, ' ');
	text = text.replace(BLOCK_CLOSE_RE, '\n');
	text = text.replace(BLOCK_OPEN_RE, '\n');
	text = text.replace(/<[^>]+>/g, '');
	// A truncation cut can leave an unclosed final tag (e.g. `<img src="...`).
	text = text.replace(/<[a-zA-Z!/?][^>]*$/, '');
	text = decodeHtmlEntities(text);
	text = text.replace(/\u00a0/g, ' ');
	text = text.replace(/[ \t]+/g, ' ');
	text = text.replace(/ *\n */g, '\n');
	text = text.replace(/\n{3,}/g, '\n\n');
	return text.trim();
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function truncateText(
	text: string,
	maxBytes: number,
): { text: string; truncated: boolean } {
	const encoder = new TextEncoder();
	if (encoder.encode(text).byteLength <= maxBytes) {
		return { text, truncated: false };
	}
	// Slice by code points to stay UTF-8 safe.
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (encoder.encode(text.slice(0, mid)).byteLength <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	return { text: text.slice(0, lo), truncated: true };
}

import type { ParserMeta } from '../src/parsers/mod.ts';

export function testMeta(overrides: Partial<ParserMeta> = {}): ParserMeta {
	const signal = overrides.signal ?? new AbortController().signal;
	return {
		filePath: '/tmp/example.eml',
		normalizedPath: '/tmp/example.eml',
		fileName: 'example.eml',
		extension: '.eml',
		rootPath: '/tmp',
		relativePath: 'example.eml',
		ruleName: 'test-rule',
		mtimeMs: Date.UTC(2026, 11, 20, 12, 0, 0),
		size: 0,
		truncated: false,
		originalSize: 0,
		maxFileSizeBytes: 2048 * 1024,
		signal,
		...overrides,
	};
}

export function base64FromBytes(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 1) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary);
}

export function base64FromText(text: string): string {
	return base64FromBytes(new TextEncoder().encode(text));
}

export function utf8Bytes(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

/** Exact GBK bytes for "中文" (D6 D0 CE C4). */
export const GBK_ZHONGWEN = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);

export function quotedPrintableText(text: string, wrapAt = 76): string {
	const bytes = utf8Bytes(text);
	let line = '';
	const lines: string[] = [];
	for (const b of bytes) {
		let token: string;
		if (
			(b >= 33 && b <= 60) || (b >= 62 && b <= 126) ||
			b === 32 || b === 9
		) {
			token = String.fromCharCode(b);
		} else {
			token = '=' + b.toString(16).toUpperCase().padStart(2, '0');
		}
		if (line.length + token.length > wrapAt) {
			lines.push(line + '=');
			line = '';
		}
		line += token;
	}
	if (line !== '') lines.push(line);
	return lines.join('\r\n');
}

export async function withTempDir<T>(
	fn: (dir: string) => T | Promise<T>,
): Promise<T> {
	const dir = await Deno.makeTempDir({ prefix: 'gety-ext-files-test-' });
	try {
		return await fn(dir);
	} finally {
		await Deno.remove(dir, { recursive: true }).catch(() => {});
	}
}

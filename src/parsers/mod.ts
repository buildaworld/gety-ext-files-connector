/** Pluggable file-parser contract and registry. */

export type ParserSource = Uint8Array | ReadableStream<Uint8Array>;

export type TruncateMode = 'head_tail' | 'head_only';

export type ParserMeta = {
	/** Original absolute file path. */
	filePath: string;
	normalizedPath: string;
	fileName: string;
	/** Lowercase extension matched by the rule, or `*`. */
	extension: string;
	rootPath: string;
	relativePath: string;
	ruleName: string;
	mtimeMs: number;
	/** Original file size on disk. */
	size: number;
	/** True when bytes are a bounded excerpt because the file exceeded the cap. */
	truncated: boolean;
	/** Original size on disk (same as size; explicit for parsers). */
	originalSize: number;
	maxFileSizeBytes: number;
	signal: AbortSignal;
};

export type ParsedMetadataValue =
	| string
	| number
	| boolean
	| null
	| string[];

export type ParsedFile = {
	title: string;
	content: string;
	contentFormat?: 'plaintext' | 'markdown';
	metadata: Record<string, ParsedMetadataValue>;
	/** RFC 3339 timestamp. */
	updatedAt: string;
};

/**
 * A pluggable file parser. Add a new format by writing one module that
 * implements this interface and registering it in defaultRegistry().
 */
export interface FileParser {
	readonly id: string;
	readonly version: number;
	/** Lowercase extensions with dot (e.g. `.eml`); `*` marks declarative coverage only. */
	readonly extensions: readonly string[];
	/**
	 * How the scanner bounds files larger than the configured size cap:
	 * `head_tail` (default, 70% head + 30% tail) or `head_only` (read only the
	 * first maxBytes; used by `.eml` so tail binary attachments/Base64 can never
	 * be stitched onto a text part cut mid-stream).
	 */
	readonly truncateMode?: TruncateMode;
	parse(
		source: ParserSource,
		meta: ParserMeta,
	): ParsedFile | Promise<ParsedFile>;
}

export class ParserLookupError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ParserLookupError';
	}
}

export class ParserRegistry {
	private readonly byId = new Map<string, FileParser>();
	private readonly byExtension = new Map<string, FileParser>();
	private fallbackParser: FileParser | null = null;

	register(parser: FileParser, options: { fallback?: boolean } = {}): this {
		if (this.byId.has(parser.id)) {
			throw new Error(`Duplicate parser id "${parser.id}"`);
		}
		this.byId.set(parser.id, parser);
		for (const rawExt of parser.extensions) {
			const ext = rawExt.trim().toLowerCase();
			if (ext === '' || ext === '*') continue;
			if (this.byExtension.has(ext)) {
				throw new Error(`Duplicate parser extension "${ext}" (${parser.id})`);
			}
			this.byExtension.set(ext, parser);
		}
		if (options.fallback) this.fallbackParser = parser;
		return this;
	}

	/** Set/replace the fallback for unknown extensions (normally plain_text). */
	setFallback(parser: FileParser): this {
		if (!this.byId.has(parser.id)) {
			throw new Error(`Fallback parser "${parser.id}" is not registered`);
		}
		this.fallbackParser = parser;
		return this;
	}

	getById(id: string): FileParser | null {
		return this.byId.get(id) ?? null;
	}

	requireById(id: string): FileParser {
		const parser = this.getById(id);
		if (!parser) {
			throw new ParserLookupError(
				`unknown parser "${id}"; available: ${
					[...this.byId.keys()].join(', ')
				}`,
			);
		}
		return parser;
	}

	/** Explicit rule parser wins; otherwise extension map; otherwise fallback plain_text. */
	resolve(extension: string, explicitParserId?: string | null): FileParser {
		if (explicitParserId && explicitParserId !== 'auto') {
			return this.requireById(explicitParserId);
		}
		const ext = extension.toLowerCase();
		const byExt = this.byExtension.get(ext);
		if (byExt) return byExt;
		if (this.fallbackParser) return this.fallbackParser;
		throw new ParserLookupError(
			`no parser registered for extension "${extension}" and no fallback`,
		);
	}

	list(): FileParser[] {
		return [...this.byId.values()];
	}
}

export function throwIfAborted(signal: AbortSignal): void {
	if (signal.aborted) {
		throw signal.reason instanceof Error
			? signal.reason
			: new DOMException('The operation was aborted.', 'AbortError');
	}
}

export async function sourceToBytes(
	source: ParserSource,
	signal: AbortSignal,
): Promise<Uint8Array> {
	if (source instanceof Uint8Array) {
		throwIfAborted(signal);
		return source;
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = source.getReader();
	try {
		while (true) {
			throwIfAborted(signal);
			const { done, value } = await reader.read();
			if (done) break;
			if (value && value.byteLength > 0) {
				chunks.push(value);
				total += value.byteLength;
			}
		}
	} finally {
		reader.releaseLock();
	}
	throwIfAborted(signal);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

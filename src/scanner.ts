/**
 * Read-only filesystem discovery, bounded file reading, and Gety document
 * construction for the extensible file-types connector.
 */

import { join, normalize, resolve } from 'node:path';
import type { WireDoc } from '@gety-ai/connector-sdk';
import {
	type ConnectorOptions,
	isExtensionSuppressed,
	type ScanRule,
} from './config.ts';
import {
	isExcludedPath,
	matchExtension,
	normalizeAbsolutePath,
	type PathEnv,
	pathInside,
	relativeInside,
	safeFileName,
} from './paths.ts';
import type {
	FileParser,
	ParsedFile,
	ParserMeta,
	ParserRegistry,
} from './parsers/mod.ts';
import { throwIfAborted } from './parsers/mod.ts';
import { formatBytes } from './text.ts';

export type Candidate = {
	filePath: string;
	normalizedPath: string;
	rootPath: string;
	relativePath: string;
	fileName: string;
	extension: string;
	ruleName: string;
	ruleIndex: number;
	mtimeMs: number;
	size: number;
	maxFileSizeKb: number;
	parser: FileParser;
};

export type DiscoveryResult = {
	candidates: Map<string, Candidate>;
	configuredRoots: string[];
	/** Roots that were walked without an error (safe for deletion detection). */
	completeRoots: Set<string>;
	missingRoots: string[];
	incompleteRoots: string[];
	skippedSymlinks: number;
};

export type BoundedFile = {
	bytes: Uint8Array;
	truncated: boolean;
	originalSize: number;
	maxFileSizeBytes: number;
};

export function docIdForPath(normalizedPath: string): Promise<string> {
	const bytes = new TextEncoder().encode(normalizedPath);
	return crypto.subtle.digest('SHA-256', bytes).then((digest) => {
		const hex = [...new Uint8Array(digest)]
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');
		return `extfile:${hex}`;
	});
}

function logWarning(
	logger: (message: string) => void,
	message: string,
): void {
	logger(`gety_ext_files: ${message}`);
}

function resolveFileExtension(fileName: string, matched: string): string {
	if (matched !== '*') return matched;
	const lower = fileName.toLowerCase();
	const dot = lower.lastIndexOf('.');
	if (dot < 0 || dot === lower.length - 1) return '*';
	return lower.slice(dot);
}

function resolveRuleParser(
	rule: ScanRule,
	extension: string,
	registry: ParserRegistry,
): FileParser {
	return registry.resolve(extension, rule.parserId);
}

async function walkRoot(
	rule: ScanRule,
	rootPath: string,
	registry: ParserRegistry,
	options: ConnectorOptions,
	candidates: Map<string, Candidate>,
	ruleIndex: number,
	signal: AbortSignal,
	logger: (message: string) => void,
	stats: { skippedSymlinks: number },
): Promise<void> {
	const visit = async (dirAbs: string, relDir: string): Promise<void> => {
		throwIfAborted(signal);
		const entries = [];
		for await (const entry of Deno.readDir(dirAbs)) {
			throwIfAborted(signal);
			entries.push(entry);
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			throwIfAborted(signal);
			const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
			const absPath = join(dirAbs, entry.name);
			if (entry.isSymlink) {
				stats.skippedSymlinks += 1;
				continue;
			}
			if (entry.isDirectory) {
				if (isExcludedPath(relPath, true, rule.excludePatterns)) continue;
				await visit(absPath, relPath);
				continue;
			}
			if (!entry.isFile) continue;
			if (isExcludedPath(relPath, false, rule.excludePatterns)) continue;
			const matched = matchExtension(entry.name, rule.extensions);
			if (matched == null) continue;
			// Wildcard rules resolve the real suffix so parser routing and native/
			// disabled extension suppression still work for every file.
			const extension = resolveFileExtension(entry.name, matched);
			if (isExtensionSuppressed(extension, options)) continue;
			let stat: Deno.FileInfo;
			try {
				stat = await Deno.stat(absPath);
			} catch (error) {
				if (error instanceof Deno.errors.NotFound) continue;
				throw error;
			}
			if (!stat.isFile) continue;
			const normalizedPath = normalize(resolve(absPath));
			if (!pathInside(rootPath, normalizedPath)) {
				logWarning(logger, `skipping path outside configured root: ${absPath}`);
				continue;
			}
			const relativePath = relativeInside(rootPath, normalizedPath);
			if (relativePath == null) continue;
			if (candidates.has(normalizedPath)) continue; // first rule/path wins
			const parser = resolveRuleParser(rule, extension, registry);
			const fileName = safeFileName(entry.name);
			candidates.set(normalizedPath, {
				filePath: normalizedPath,
				normalizedPath,
				rootPath,
				relativePath,
				fileName,
				extension,
				ruleName: rule.name,
				ruleIndex,
				mtimeMs: Math.floor(stat.mtime?.getTime() ?? 0),
				size: stat.size,
				maxFileSizeKb: rule.maxFileSizeKb,
				parser,
			});
		}
	};
	await visit(rootPath, '');
}

/**
 * Walk all rules synchronously-ish (async dir reads), pruning excluded dirs,
 * skipping symlinks, and recording incomplete/missing roots for deletion safety.
 */
export async function discoverFiles(
	options: ConnectorOptions,
	registry: ParserRegistry,
	context: {
		homeDir?: unknown;
		env?: PathEnv;
		signal: AbortSignal;
		logger?: (message: string) => void;
	},
): Promise<DiscoveryResult> {
	const logger = context.logger ?? ((m: string) => console.warn(m));
	const signal = context.signal;
	const candidates = new Map<string, Candidate>();
	const configuredRoots: string[] = [];
	const completeRoots = new Set<string>();
	const missingRoots: string[] = [];
	const incompleteRoots: string[] = [];
	const stats = { skippedSymlinks: 0 };
	for (let ruleIndex = 0; ruleIndex < options.rules.length; ruleIndex += 1) {
		const rule = options.rules[ruleIndex];
		for (const rawRoot of rule.paths) {
			throwIfAborted(signal);
			let rootPath: string;
			try {
				rootPath = normalizeAbsolutePath(rawRoot, context.homeDir, context.env);
			} catch (error) {
				logWarning(
					logger,
					`rule "${rule.name}" skips invalid path "${rawRoot}": ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				continue;
			}
			if (!configuredRoots.includes(rootPath)) configuredRoots.push(rootPath);
			let info: Deno.FileInfo;
			try {
				info = await Deno.stat(rootPath);
			} catch (error) {
				if (
					error instanceof Deno.errors.NotFound ||
					error instanceof Deno.errors.PermissionDenied ||
					error instanceof Deno.errors.NotADirectory
				) {
					if (!missingRoots.includes(rootPath)) missingRoots.push(rootPath);
					logWarning(
						logger,
						`rule "${rule.name}" path unavailable (kept indexed files untouched): ${rootPath}`,
					);
					continue;
				}
				throw error;
			}
			if (!info.isDirectory) {
				if (!missingRoots.includes(rootPath)) missingRoots.push(rootPath);
				logWarning(
					logger,
					`rule "${rule.name}" path is not a directory: ${rootPath}`,
				);
				continue;
			}
			try {
				await walkRoot(
					rule,
					rootPath,
					registry,
					options,
					candidates,
					ruleIndex,
					signal,
					logger,
					stats,
				);
				completeRoots.add(rootPath);
			} catch (error) {
				if (signal.aborted) throw error;
				if (!incompleteRoots.includes(rootPath)) incompleteRoots.push(rootPath);
				logWarning(
					logger,
					`rule "${rule.name}" walk incomplete (files under this root will not be tombstoned): ${rootPath}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
	}
	return {
		candidates,
		configuredRoots,
		completeRoots,
		missingRoots,
		incompleteRoots,
		skippedSymlinks: stats.skippedSymlinks,
	};
}

async function readRange(
	file: Deno.FsFile,
	offset: number,
	length: number,
	signal: AbortSignal,
): Promise<Uint8Array> {
	if (length <= 0) return new Uint8Array(0);
	await file.seek(offset, Deno.SeekMode.Start);
	const out = new Uint8Array(length);
	let readTotal = 0;
	while (readTotal < length) {
		throwIfAborted(signal);
		const n = await file.read(out.subarray(readTotal, length));
		if (n == null || n === 0) break;
		readTotal += n;
	}
	return out.subarray(0, readTotal);
}

/**
 * Read a file with a hard cap. Oversized files use the parser's declared
 * truncateMode: `head_only` reads only the first maxBytes (`.eml`, so tail
 * binary attachments never get stitched onto a text part cut mid-stream);
 * `head_tail` (default for `.log`/plain text) reads head 70% + tail 30% with
 * an explicit ASCII truncation marker.
 */
export async function readBoundedFile(
	candidate: Candidate,
	signal: AbortSignal,
): Promise<BoundedFile> {
	throwIfAborted(signal);
	const maxBytes = candidate.maxFileSizeKb * 1024;
	let file: Deno.FsFile;
	try {
		file = await Deno.open(candidate.filePath, { read: true });
	} catch (error) {
		throw error;
	}
	try {
		const stat = await file.stat();
		throwIfAborted(signal);
		const size = stat.size;
		if (size <= maxBytes) {
			const bytes = await readRange(file, 0, size, signal);
			return {
				bytes,
				truncated: false,
				originalSize: size,
				maxFileSizeBytes: maxBytes,
			};
		}
		if (candidate.parser.truncateMode === 'head_only') {
			const head = await readRange(file, 0, maxBytes, signal);
			throwIfAborted(signal);
			return {
				bytes: head,
				truncated: true,
				originalSize: size,
				maxFileSizeBytes: maxBytes,
			};
		}
		const headLen = Math.max(1, Math.floor(maxBytes * 0.7));
		const tailLen = Math.max(0, maxBytes - headLen);
		const head = await readRange(file, 0, headLen, signal);
		throwIfAborted(signal);
		const tail = tailLen > 0
			? await readRange(file, Math.max(0, size - tailLen), tailLen, signal)
			: new Uint8Array(0);
		throwIfAborted(signal);
		const omitted = Math.max(0, size - head.byteLength - tail.byteLength);
		const marker =
			`\n\n[TRUNCATED_BY_GETY_EXT_FILES: omitted ${omitted} bytes; original size ${size} bytes]\n\n`;
		const markerBytes = new TextEncoder().encode(marker);
		const bytes = new Uint8Array(
			head.byteLength + markerBytes.byteLength + tail.byteLength,
		);
		bytes.set(head, 0);
		bytes.set(markerBytes, head.byteLength);
		bytes.set(tail, head.byteLength + markerBytes.byteLength);
		return {
			bytes,
			truncated: true,
			originalSize: size,
			maxFileSizeBytes: maxBytes,
		};
	} finally {
		try {
			file.close();
		} catch {
			// ignore
		}
	}
}

export function parserMetaFor(
	candidate: Candidate,
	bounded: BoundedFile,
	signal: AbortSignal,
): ParserMeta {
	return {
		filePath: candidate.filePath,
		normalizedPath: candidate.normalizedPath,
		fileName: candidate.fileName,
		extension: candidate.extension,
		rootPath: candidate.rootPath,
		relativePath: candidate.relativePath,
		ruleName: candidate.ruleName,
		mtimeMs: candidate.mtimeMs,
		size: bounded.originalSize,
		truncated: bounded.truncated,
		originalSize: bounded.originalSize,
		maxFileSizeBytes: bounded.maxFileSizeBytes,
		signal,
	};
}

export function buildWireDoc(
	candidate: Candidate,
	parsed: ParsedFile,
	docId: string,
	truncated: boolean,
	originalSize: number,
): WireDoc {
	const docType = candidate.extension === '*'
		? 'file'
		: `file:${candidate.extension.replace(/^\./, '')}`;
	// Parser metadata first, then system fields override so a plugin can never
	// break doc_link (`url`) or the scanner's own incremental bookkeeping.
	const metadata: Record<string, string | number | boolean | null> = {};
	for (const [key, value] of Object.entries(parsed.metadata ?? {})) {
		metadata[key] = Array.isArray(value) ? value.join(', ') : value;
	}
	Object.assign(
		metadata,
		{
			url: candidate.filePath,
			path: candidate.filePath,
			normalized_path: candidate.normalizedPath,
			file_name: candidate.fileName,
			extension: candidate.extension,
			parser: candidate.parser.id,
			parser_version: candidate.parser.version,
			rule_name: candidate.ruleName,
			root_path: candidate.rootPath,
			relative_path: candidate.relativePath,
			mtime: new Date(candidate.mtimeMs).toISOString(),
			size: originalSize,
			truncated,
		} satisfies Record<string, string | number | boolean | null>,
	);
	// A display-friendly truncation note is also reflected in metadata.
	metadata.truncated_summary = truncated
		? `truncated from ${formatBytes(originalSize)} to ${
			formatBytes(candidate.maxFileSizeKb * 1024)
		} excerpt`
		: '';
	return {
		id: docId,
		title: parsed.title || candidate.fileName,
		content: parsed.content,
		content_format: parsed.contentFormat === 'markdown'
			? 'markdown'
			: 'plaintext',
		metadata,
		doc_updated_at: parsed.updatedAt ||
			new Date(candidate.mtimeMs).toISOString(),
		parent_id: null,
		hide_from_search: false,
		doc_type: docType,
		original_file_size: originalSize,
	};
}

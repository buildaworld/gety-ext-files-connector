/**
 * Config parsing / normalisation.
 *
 * Gety 0.8 config fields are flat strings/numbers, so multi-path + multi-format
 * rules arrive as a JSON string in `rules` (or the legacy `roots` + `extensions`
 * fallback). Every field is validated here; bad JSON or an unknown explicit
 * parser fails sync with a clear error instead of silently scanning nothing.
 */

import type { ParserRegistry } from './parsers/mod.ts';
import { globToRegExp, normalizeAbsolutePath, type PathEnv } from './paths.ts';

export const DEFAULT_MAX_FILE_SIZE_KB = 2048;
export const MAX_FILE_SIZE_KB = 8192;
export const DEFAULT_MAX_FILES_PER_POLL = 2000;
export const MAX_FILES_PER_POLL = 100000;
export const DEFAULT_EXTENSIONS = [
	'.eml',
	'.log',
	'.conf',
	'.cfg',
	'.ini',
	'.yaml',
	'.yml',
	'.toml',
	'.json',
	'.csv',
] as const;
export const BUILTIN_EXCLUDE_PATTERNS = [
	'.git/',
	'node_modules/',
	'@eaDir/',
] as const;
/**
 * Extensions Gety 0.8.0's native `folder` source already extracts. Skipped by
 * default so a misconfigured rule cannot double-index the same file.
 */
export const GETY_NATIVE_EXTENSIONS = [
	'.txt',
	'.md',
	'.html',
	'.htm',
	'.pdf',
	'.doc',
	'.docx',
	'.xls',
	'.xlsx',
	'.ppt',
	'.pptx',
	'.jpg',
	'.jpeg',
	'.png',
	'.gif',
	'.bmp',
	'.tif',
] as const;

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ConfigError';
	}
}

export type ScanRule = {
	name: string;
	paths: string[];
	extensions: string[];
	excludePatterns: string[];
	maxFileSizeKb: number;
	/** null means auto-route by extension; otherwise an explicit parser id. */
	parserId: string | null;
};

export type ConnectorOptions = {
	rules: ScanRule[];
	maxFilesPerPoll: number;
	maxFileSizeKb: number;
	/** Extensions suppressed everywhere; existing docs are tombstoned next poll. */
	disabledExtensions: string[];
	/** Skip extensions Gety 0.8.0 already extracts natively (default true). */
	skipGetyNativeExtensions: boolean;
};

type ParseOptions = {
	registry?: ParserRegistry;
	homeDir?: unknown;
	env?: PathEnv;
};

function asRecord(raw: unknown): Record<string, unknown> {
	if (raw == null) return {};
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (trimmed === '') return {};
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			// fallthrough
		}
		throw new ConfigError('config must be a JSON object');
	}
	if (typeof raw !== 'object' || Array.isArray(raw)) {
		throw new ConfigError('config must be an object');
	}
	return raw as Record<string, unknown>;
}

function parseNumberSetting(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	const n = typeof value === 'number'
		? value
		: typeof value === 'string' && value.trim() !== ''
		? Number(value)
		: NaN;
	if (!Number.isFinite(n) || n <= 0) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
}

function parseBooleanSetting(value: unknown, fallback: boolean): boolean {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return value !== 0;
	if (typeof value === 'string') {
		const normalized = value.trim().toLowerCase();
		if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
		if (['false', '0', 'no', 'off'].includes(normalized)) return false;
	}
	return fallback;
}

function splitList(value: unknown, separators = /[\n,;]+/): string[] {
	if (Array.isArray(value)) {
		return value.filter((x) => typeof x === 'string').map((x) => x.trim())
			.filter(Boolean);
	}
	if (typeof value !== 'string') return [];
	const trimmed = value.trim();
	if (trimmed === '') return [];
	if (trimmed.startsWith('[')) {
		try {
			const parsed = JSON.parse(trimmed);
			if (Array.isArray(parsed)) {
				return parsed.filter((x) => typeof x === 'string').map((x) => x.trim())
					.filter(Boolean);
			}
		} catch {
			// fall through to plain text list
		}
	}
	return trimmed.split(separators).map((x) => x.trim()).filter(Boolean);
}

function normalizeExtensions(
	values: string[],
	context: string,
	allowEmpty = false,
): string[] {
	const out: string[] = [];
	for (const raw of values) {
		let ext = raw.trim().toLowerCase();
		if (ext === '') continue;
		if (ext === '*') {
			if (!out.includes('*')) out.push('*');
			continue;
		}
		if (!ext.startsWith('.')) ext = '.' + ext;
		if (/[\\/]/.test(ext) || ext.includes('\0')) {
			throw new ConfigError(`${context}: invalid extension "${raw}"`);
		}
		if (!out.includes(ext)) out.push(ext);
	}
	if (out.length === 0 && !allowEmpty) {
		throw new ConfigError(`${context}: extensions must not be empty`);
	}
	return out;
}

function parseRulesJson(value: unknown): unknown[] | null {
	if (value == null) return null;
	if (typeof value !== 'string') {
		if (Array.isArray(value)) return value;
		throw new ConfigError('rules must be a JSON array string');
	}
	const trimmed = value.trim();
	if (trimmed === '') return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch (error) {
		throw new ConfigError(
			`rules is not valid JSON: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	if (Array.isArray(parsed)) return parsed;
	if (
		parsed && typeof parsed === 'object' &&
		Array.isArray((parsed as { rules?: unknown }).rules)
	) {
		return (parsed as { rules: unknown[] }).rules;
	}
	throw new ConfigError('rules must be a JSON array (or {"rules":[...]})');
}

function parseRule(
	rawRule: unknown,
	index: number,
	global: {
		extensions: string[];
		excludePatterns: string[];
		maxFileSizeKb: number;
	},
	options: ParseOptions,
): ScanRule {
	if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
		throw new ConfigError(`rules[${index}] must be an object`);
	}
	const record = rawRule as Record<string, unknown>;
	const name = typeof record.name === 'string' && record.name.trim() !== ''
		? record.name.trim()
		: `rule-${index + 1}`;
	const rawPaths = record.paths ?? null;
	const pathStrings = Array.isArray(rawPaths)
		? rawPaths.filter((p): p is string => typeof p === 'string')
		: typeof rawPaths === 'string'
		? splitList(rawPaths, /[\n;]+/)
		: [];
	if (pathStrings.length === 0) {
		throw new ConfigError(
			`rules[${index}] (${name}): paths must contain at least one directory`,
		);
	}
	const paths: string[] = [];
	for (const rawPath of pathStrings) {
		if (rawPath.trim() === '') continue;
		let normalized: string;
		try {
			normalized = normalizeAbsolutePath(rawPath, options.homeDir, options.env);
		} catch (error) {
			throw new ConfigError(
				`rules[${index}] (${name}): ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		if (!paths.includes(normalized)) paths.push(normalized);
	}
	if (paths.length === 0) {
		throw new ConfigError(
			`rules[${index}] (${name}): paths must contain at least one directory`,
		);
	}

	const extensionsRaw = record.extensions !== undefined
		? splitList(record.extensions, /[\s,;]+/)
		: global.extensions;
	const extensions = normalizeExtensions(
		extensionsRaw,
		`rules[${index}] (${name})`,
	);

	const excludeSource = record.exclude_patterns !== undefined
		? splitList(record.exclude_patterns, /[\n,;]+/)
		: global.excludePatterns;
	const excludePatterns: string[] = [...BUILTIN_EXCLUDE_PATTERNS];
	for (const pattern of excludeSource) {
		if (pattern !== '' && !excludePatterns.includes(pattern)) {
			excludePatterns.push(pattern);
		}
	}
	for (const pattern of excludePatterns) {
		try {
			globToRegExp(pattern.replace(/\/+$/, '') || pattern);
		} catch (error) {
			throw new ConfigError(
				`rules[${index}] (${name}): invalid exclude pattern "${pattern}": ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	const maxFileSizeKb = record.max_file_size_kb !== undefined
		? parseNumberSetting(
			record.max_file_size_kb,
			global.maxFileSizeKb,
			1,
			MAX_FILE_SIZE_KB,
		)
		: global.maxFileSizeKb;

	let parserId: string | null = null;
	if (record.parser !== undefined && record.parser !== null) {
		const rawParser = String(record.parser).trim();
		if (rawParser !== '' && rawParser.toLowerCase() !== 'auto') {
			if (options.registry && !options.registry.getById(rawParser)) {
				throw new ConfigError(
					`rules[${index}] (${name}): unknown parser "${rawParser}"; available: ${
						options.registry.list().map((p) => p.id).join(', ')
					}`,
				);
			}
			parserId = rawParser;
		}
	}
	return { name, paths, extensions, excludePatterns, maxFileSizeKb, parserId };
}

export function parseConfig(
	raw: unknown,
	options: ParseOptions = {},
): ConnectorOptions {
	const config = asRecord(raw);
	const globalMaxFileSizeKb = parseNumberSetting(
		config.max_file_size_kb,
		DEFAULT_MAX_FILE_SIZE_KB,
		1,
		MAX_FILE_SIZE_KB,
	);
	const globalExtensionsRaw = config.extensions !== undefined
		? splitList(config.extensions, /[\s,;]+/)
		: [...DEFAULT_EXTENSIONS];
	// Clearing the optional top-level text field means "use the built-in
	// defaults", not "no extensions allowed".
	const globalExtensions = normalizeExtensions(
		globalExtensionsRaw.length > 0
			? globalExtensionsRaw
			: [...DEFAULT_EXTENSIONS],
		'extensions',
	);
	const globalExcludePatterns = config.exclude_patterns !== undefined
		? splitList(config.exclude_patterns, /[\n,;]+/)
		: [];
	const maxFilesPerPoll = parseNumberSetting(
		config.max_files_per_poll,
		DEFAULT_MAX_FILES_PER_POLL,
		1,
		MAX_FILES_PER_POLL,
	);

	const rawRules = parseRulesJson(config.rules);
	let rules: ScanRule[];
	if (rawRules && rawRules.length > 0) {
		rules = rawRules.map((r, idx) =>
			parseRule(r, idx, {
				extensions: globalExtensions,
				excludePatterns: globalExcludePatterns,
				maxFileSizeKb: globalMaxFileSizeKb,
			}, options)
		);
	} else {
		const roots = splitList(config.roots, /[\n,;]+/);
		if (roots.length === 0) {
			// Fresh install with no paths configured: a valid, silent standby
			// state. Existing rows (if any) are tombstoned by the poll's normal
			// root-removal logic.
			rules = [];
		} else {
			rules = [
				parseRule(
					{
						name: 'default',
						paths: roots,
						extensions: config.extensions !== undefined
							? globalExtensions
							: [...DEFAULT_EXTENSIONS],
						exclude_patterns: globalExcludePatterns,
						max_file_size_kb: globalMaxFileSizeKb,
					},
					0,
					{
						extensions: globalExtensions,
						excludePatterns: globalExcludePatterns,
						maxFileSizeKb: globalMaxFileSizeKb,
					},
					options,
				),
			];
		}
	}
	const disabledExtensions = normalizeExtensions(
		splitList(config.disabled_extensions, /[\s,;]+/),
		'disabled_extensions',
		true,
	);
	const skipGetyNativeExtensions = parseBooleanSetting(
		config.skip_gety_native_extensions,
		true,
	);
	return {
		rules,
		maxFilesPerPoll,
		maxFileSizeKb: globalMaxFileSizeKb,
		disabledExtensions,
		skipGetyNativeExtensions,
	};
}

/** True when a matched file extension must be skipped/suppressed globally. */
export function isExtensionSuppressed(
	extension: string,
	options: Pick<
		ConnectorOptions,
		'disabledExtensions' | 'skipGetyNativeExtensions'
	>,
): boolean {
	const ext = extension.trim().toLowerCase();
	if (ext === '') return false;
	if (options.disabledExtensions.includes('*')) return true;
	if (options.disabledExtensions.includes(ext)) return true;
	return options.skipGetyNativeExtensions &&
		(GETY_NATIVE_EXTENSIONS as readonly string[]).includes(ext);
}

/**
 * Same suppression check for an already indexed path. Used during deletion
 * detection so explicitly disabled extensions (or newly enabled native skip)
 * are tombstoned even if the root is temporarily unavailable.
 */
export function isPathSuppressed(
	normalizedPath: string,
	options: Pick<
		ConnectorOptions,
		'disabledExtensions' | 'skipGetyNativeExtensions'
	>,
): boolean {
	const lower = normalizedPath.toLowerCase();
	if (options.disabledExtensions.includes('*')) return true;
	for (const ext of options.disabledExtensions) {
		if (ext !== '*' && lower.endsWith(ext)) return true;
	}
	if (options.skipGetyNativeExtensions) {
		for (const ext of GETY_NATIVE_EXTENSIONS) {
			if (lower.endsWith(ext)) return true;
		}
	}
	return false;
}

export function rulesSignature(options: ConnectorOptions): string {
	return JSON.stringify(
		options.rules.map((r) => ({
			name: r.name,
			paths: r.paths,
			extensions: r.extensions,
			exclude: r.excludePatterns,
			max: r.maxFileSizeKb,
			parser: r.parserId,
		})),
	);
}

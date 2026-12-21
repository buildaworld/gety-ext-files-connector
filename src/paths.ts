/** Path, home fallback, and exclusion-rule helpers (pure/testable). */

import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

export const CONNECTOR_ID = 'gety-ext-files-connector';

export const FOUR_LEVEL_DATA_SEGMENTS = [
	'connectors',
	'deno',
	CONNECTOR_ID,
	'data',
] as const;

export type PathEnv = {
	HOME?: string;
	USERPROFILE?: string;
	APPDATA?: string;
};

function cleanRoot(value: string): string {
	const trimmed = value.trim();
	if (trimmed === '') return '';
	if (trimmed === '/' || trimmed === '\\') return trimmed;
	return trimmed.replace(/[\\/]+$/, '');
}

/** Host homeDir wins; an empty/whitespace value falls back to HOME/USERPROFILE. */
export function resolveHomeDir(
	homeDir: unknown,
	env: PathEnv = Deno.env.toObject(),
): string {
	const explicit = typeof homeDir === 'string' ? cleanRoot(homeDir) : '';
	if (explicit !== '') return explicit;
	return cleanRoot(env.HOME ?? '') || cleanRoot(env.USERPROFILE ?? '');
}

/**
 * Resolve this connector's private state directory.
 *
 * Gety 0.8 passes an absolute per-connector dataDir
 * (`<app_data>/connectors/deno/<id>/data`). When it is absent (older/tests) we
 * reconstruct the same 4-level `connectors/deno/<id>/data` layout under the
 * platform app-data directory from the host homeDir, falling back to
 * HOME/USERPROFILE if homeDir is empty/whitespace.
 */
export function resolveDataDir(
	dataDir: unknown,
	homeDir: unknown,
	options: {
		connectorId?: string;
		platform?: string;
		env?: PathEnv;
	} = {},
): string {
	const explicit = typeof dataDir === 'string' ? dataDir.trim() : '';
	if (explicit !== '') {
		return cleanRoot(resolve(explicit));
	}
	const env = options.env ?? Deno.env.toObject();
	const home = resolveHomeDir(homeDir, env);
	if (home === '') {
		throw new Error(
			'connector dataDir is empty and neither homeDir nor HOME/USERPROFILE is available',
		);
	}
	const connectorId = options.connectorId ?? CONNECTOR_ID;
	const platform = options.platform ?? Deno.build.os;
	let appData: string;
	if (platform === 'windows') {
		const app = cleanRoot(env.APPDATA ?? '');
		appData = join(app || join(home, 'AppData', 'Roaming'), 'ai.gety', 'data');
	} else if (platform === 'darwin') {
		appData = join(home, 'Library', 'Application Support', 'ai.gety', 'data');
	} else {
		appData = join(home, '.local', 'share', 'ai.gety', 'data');
	}
	return join(appData, 'connectors', 'deno', connectorId, 'data');
}

/** Expand `~` / `~/...` against homeDir (fallback HOME/USERPROFILE). */
export function expandHomePath(
	input: string,
	homeDir: unknown,
	env: PathEnv = Deno.env.toObject(),
): string {
	if (input === '~') {
		const home = resolveHomeDir(homeDir, env);
		if (home === '') {
			throw new Error(
				'cannot expand ~: homeDir and HOME/USERPROFILE are empty',
			);
		}
		return home;
	}
	if (input.startsWith('~/') || input.startsWith('~\\')) {
		const home = resolveHomeDir(homeDir, env);
		if (home === '') {
			throw new Error(
				'cannot expand ~: homeDir and HOME/USERPROFILE are empty',
			);
		}
		return join(home, input.slice(2));
	}
	return input;
}

export function normalizeAbsolutePath(
	input: string,
	homeDir: unknown,
	env: PathEnv = Deno.env.toObject(),
): string {
	const raw = expandHomePath(input.trim(), homeDir, env);
	if (raw === '' || !isAbsolute(raw)) {
		throw new Error(`scan path must be absolute or ~/...: ${input}`);
	}
	return cleanRoot(normalize(resolve(raw)));
}

export function toPosixPath(value: string): string {
	return value.split(sep).join('/').replace(/\\/g, '/');
}

/** Relative POSIX path inside root, or null when the file is outside root. */
export function relativeInside(root: string, target: string): string | null {
	const rel = relative(root, target);
	if (rel === '' || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
		return null;
	}
	const posix = toPosixPath(rel);
	if (posix === '..' || posix.startsWith('../')) return null;
	return posix;
}

export function pathInside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function globToRegExp(glob: string): RegExp {
	let out = '^';
	for (let i = 0; i < glob.length; i += 1) {
		const ch = glob[i];
		if (ch === '*') {
			if (glob[i + 1] === '*') {
				out += '.*';
				i += 1;
			} else {
				out += '[^/]*';
			}
		} else if (ch === '?') {
			out += '[^/]';
		} else {
			out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
		}
	}
	out += '$';
	return new RegExp(out);
}

/**
 * Exclude patterns support:
 * - `archive/` (trailing slash): any directory segment matching the glob;
 * - no slash (`*.tmp`, `@eaDir`): any path segment (including filename);
 * - slash globs (e.g. foo/<star>/bar.log or two-star directory): full relative POSIX path.
 */
export function isExcludedPath(
	relativePath: string,
	isDirectory: boolean,
	patterns: readonly string[],
): boolean {
	const posix = relativePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(
		/\/+$/,
		'',
	);
	if (posix === '') return false;
	const segments = posix.split('/').filter(Boolean);
	for (const rawPattern of patterns) {
		const pattern = rawPattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
		if (pattern === '') continue;
		if (pattern.endsWith('/')) {
			const p = pattern.replace(/\/+$/, '');
			if (p === '') continue;
			const rx = globToRegExp(p);
			if (segments.some((seg) => rx.test(seg))) return true;
			continue;
		}
		if (!pattern.includes('/')) {
			const rx = globToRegExp(pattern);
			if (segments.some((seg) => rx.test(seg))) return true;
			continue;
		}
		const rx = globToRegExp(pattern);
		if (rx.test(posix)) return true;
		if (isDirectory) {
			// A directory pattern also excludes everything below it.
			const prefix = segments.slice(0, -1).join('/');
			if (prefix !== '' && rx.test(prefix)) return true;
		}
	}
	return false;
}

/** Returns the matched lowercase extension (e.g. `.eml`) or null. */
export function matchExtension(
	fileName: string,
	extensions: readonly string[],
): string | null {
	const lower = fileName.toLowerCase();
	for (const ext of extensions) {
		const e = ext.toLowerCase();
		if (e === '*') return '*';
		if (e !== '' && lower.endsWith(e)) return e;
	}
	return null;
}

export function safeFileName(fileName: string): string {
	// deno-lint-ignore no-control-regex
	return fileName.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '')
		.trim() ||
		'untitled';
}

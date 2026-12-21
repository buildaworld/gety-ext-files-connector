import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import {
	BUILTIN_EXCLUDE_PATTERNS,
	ConfigError,
	DEFAULT_EXTENSIONS,
	DEFAULT_MAX_FILE_SIZE_KB,
	DEFAULT_MAX_FILES_PER_POLL,
	GETY_NATIVE_EXTENSIONS,
	isExtensionSuppressed,
	parseConfig,
} from '../src/config.ts';
import {
	expandHomePath,
	FOUR_LEVEL_DATA_SEGMENTS,
	isExcludedPath,
	matchExtension,
	normalizeAbsolutePath,
	resolveDataDir,
	resolveHomeDir,
} from '../src/paths.ts';
import { defaultRegistry, ParserRegistry } from '../src/parsers/index.ts';

Deno.test('resolveHomeDir prefers host homeDir and falls back to env when empty/whitespace', () => {
	assert.equal(
		resolveHomeDir('/host/home', { HOME: '/env-home' }),
		'/host/home',
	);
	assert.equal(resolveHomeDir('   ', { HOME: '/env-home' }), '/env-home');
	assert.equal(
		resolveHomeDir('', { USERPROFILE: 'C:\\Users\\x' }),
		'C:\\Users\\x',
	);
	assert.equal(resolveHomeDir('', {}), '');
});

Deno.test('resolveDataDir uses Gety dataDir and reconstructs 4-level fallback with homeDir/env', () => {
	assert.equal(
		resolveDataDir(
			'/host/data/connectors/deno/gety-ext-files-connector/data',
			'/host',
			{
				env: {},
			},
		),
		'/host/data/connectors/deno/gety-ext-files-connector/data',
	);
	const fallback = resolveDataDir('', '/host', {
		platform: 'darwin',
		env: {},
	});
	assert.equal(
		fallback,
		join(
			'/host',
			'Library/Application Support/ai.gety/data',
			...FOUR_LEVEL_DATA_SEGMENTS,
		),
	);
	assert.ok(
		fallback.endsWith('/connectors/deno/gety-ext-files-connector/data'),
	);
	// Empty host homeDir falls back to HOME, never "/".
	const envFallback = resolveDataDir('   ', '', {
		platform: 'darwin',
		env: { HOME: '/env-home' },
	});
	assert.ok(
		envFallback.startsWith(
			'/env-home/Library/Application Support/ai.gety/data/',
		),
	);
	assert.throws(() =>
		resolveDataDir('', '  ', { platform: 'darwin', env: {} })
	);
});

Deno.test('expandHomePath/normalizeAbsolutePath support ~ and reject relative/empty home', () => {
	assert.equal(expandHomePath('~/x/y', '/host', {}), '/host/x/y');
	assert.equal(expandHomePath('~/x', '', { HOME: '/env-home' }), '/env-home/x');
	assert.throws(() => expandHomePath('~/x', '', {}));
	assert.equal(
		normalizeAbsolutePath('/a/b/../c', '/host', {}),
		resolve('/a/c'),
	);
	assert.equal(
		normalizeAbsolutePath('~/Mail', '/host', {}),
		join('/host', 'Mail'),
	);
	assert.throws(() => normalizeAbsolutePath('relative/path', '/host', {}));
});

Deno.test('exclude patterns handle directory segments and globs', () => {
	assert.equal(isExcludedPath('Archive/log.txt', false, ['Archive/']), true);
	assert.equal(
		isExcludedPath('a/Archive/deep/log.txt', false, ['Archive/']),
		true,
	);
	assert.equal(
		isExcludedPath('archive-help/log.txt', false, ['Archive/']),
		false,
	);
	assert.equal(
		isExcludedPath('.git/config.log', false, BUILTIN_EXCLUDE_PATTERNS),
		true,
	);
	assert.equal(
		isExcludedPath('node_modules/pkg/a.log', false, BUILTIN_EXCLUDE_PATTERNS),
		true,
	);
	assert.equal(
		isExcludedPath('@eaDir/x.log', false, BUILTIN_EXCLUDE_PATTERNS),
		true,
	);
	assert.equal(isExcludedPath('logs/tmp/foo.tmp', true, ['*.tmp']), true);
	assert.equal(isExcludedPath('logs/tmp/foo.log', false, ['*.tmp']), false);
	assert.equal(
		isExcludedPath('logs/secret/foo.log', false, ['logs/secret/*']),
		true,
	);
});

Deno.test('extension matching is lowercase and supports wildcard', () => {
	assert.equal(matchExtension('A.EML', ['.eml']), '.eml');
	assert.equal(matchExtension('app.log', ['.yaml', '.log']), '.log');
	assert.equal(matchExtension('anything.bin', ['*']), '*');
	assert.equal(matchExtension('app.conf', ['.log']), null);
});

Deno.test('default manifest config has no paths and parses into zero rules', async () => {
	const manifest = JSON.parse(
		await Deno.readTextFile(new URL('../manifest.json', import.meta.url)),
	);
	assert.equal(manifest.version, '0.1.1');
	const fields = Object.fromEntries(
		manifest.config.fields.map((f: { id: string; default_value: unknown }) => [
			f.id,
			f.default_value,
		]),
	);
	assert.equal(fields.rules, '[]');
	assert.equal(fields.roots, '');
	assert.ok(
		String(manifest.config.fields[0].description).includes(
			'~/Documents/Email',
		),
	);
	const options = parseConfig(fields, {
		registry: defaultRegistry(),
		homeDir: '/host',
	});
	assert.equal(options.rules.length, 0);
	assert.deepEqual(options.disabledExtensions, []);
	assert.equal(options.skipGetyNativeExtensions, true);
	assert.equal(options.maxFilesPerPoll, DEFAULT_MAX_FILES_PER_POLL);
	assert.equal(options.maxFileSizeKb, DEFAULT_MAX_FILE_SIZE_KB);
	assert.ok(DEFAULT_EXTENSIONS.includes('.eml'));
});

Deno.test('parseConfig supports multi-path, ~ expansion, per-rule limits/parser and legacy roots', () => {
	const rules = JSON.stringify([
		{
			name: 'emails',
			paths: ['~/Documents/Email', '/data/Email2'],
			extensions: ['EML', '.eml'],
			max_file_size_kb: 512,
			parser: 'eml_mime',
		},
		{
			paths: '/tmp/logs; /tmp/logs2',
			extensions: ['.log', 'conf', '.yaml'],
			exclude_patterns: ['Archive/', '*.tmp'],
			parser: 'auto',
		},
	]);
	const options = parseConfig(
		{ rules, max_files_per_poll: '50' },
		{ registry: defaultRegistry(), homeDir: '/host', env: {} },
	);
	assert.equal(options.rules.length, 2);
	assert.deepEqual(options.rules[0].paths, [
		'/host/Documents/Email',
		'/data/Email2',
	]);
	assert.deepEqual(options.rules[0].extensions, ['.eml']);
	assert.equal(options.rules[0].parserId, 'eml_mime');
	assert.equal(options.rules[0].maxFileSizeKb, 512);
	assert.deepEqual(options.rules[1].extensions, ['.log', '.conf', '.yaml']);
	assert.equal(options.rules[1].parserId, null);
	assert.ok(options.rules[1].excludePatterns.includes('Archive/'));
	assert.ok(options.rules[1].excludePatterns.includes('.git/'));
	assert.equal(options.maxFilesPerPoll, 50);

	const legacy = parseConfig(
		{
			rules: '',
			roots: '/one\n/two',
			extensions: '.log, .conf',
			max_file_size_kb: 1024,
		},
		{ registry: defaultRegistry(), env: {} },
	);
	assert.equal(legacy.rules.length, 1);
	assert.deepEqual(legacy.rules[0].paths, ['/one', '/two']);
	assert.deepEqual(legacy.rules[0].extensions, ['.log', '.conf']);
	assert.equal(legacy.rules[0].maxFileSizeKb, 1024);
});

Deno.test('parseConfig rejects malformed JSON, unknown parser, empty paths, relative paths', () => {
	assert.throws(() => parseConfig({ rules: '{bad', roots: '/x' }), ConfigError);
	assert.throws(
		() =>
			parseConfig(
				{
					rules: JSON.stringify([{
						paths: ['/x'],
						extensions: ['.log'],
						parser: 'nope',
					}]),
				},
				{ registry: defaultRegistry() },
			),
		ConfigError,
	);
	assert.throws(
		() =>
			parseConfig(
				{ rules: JSON.stringify([{ paths: [], extensions: ['.log'] }]) },
				{ registry: defaultRegistry() },
			),
		ConfigError,
	);
	assert.throws(
		() =>
			parseConfig(
				{
					rules: JSON.stringify([{
						paths: ['relative/dir'],
						extensions: ['.log'],
					}]),
				},
				{ registry: defaultRegistry() },
			),
		ConfigError,
	);
});

Deno.test('empty rules and roots are valid silent standby but malformed inputs still fail', () => {
	const registry = defaultRegistry();
	for (
		const config of [
			{ rules: '', roots: '' },
			{ rules: '[]', roots: '' },
			{ roots: '   ', rules: ' \t ' },
			{},
		]
	) {
		const options = parseConfig(config, { registry });
		assert.deepEqual(options.rules, []);
		assert.deepEqual(options.disabledExtensions, []);
	}
	assert.throws(
		() => parseConfig({ rules: '{"bad"' }, { registry }),
		ConfigError,
	);
	assert.throws(
		() => parseConfig({ rules: '[', roots: '/x' }, { registry }),
		ConfigError,
	);
	assert.throws(
		() => parseConfig({ rules: '{"rules":"not-array"}' }, { registry }),
		ConfigError,
	);
	assert.throws(
		() =>
			parseConfig(
				{ rules: '', roots: 'relative/dir' },
				{ registry },
			),
		ConfigError,
	);
});

Deno.test('empty top-level extensions text falls back to DEFAULT_EXTENSIONS', () => {
	const registry = defaultRegistry();
	for (const extensions of ['', '   ', '[]']) {
		const options = parseConfig(
			{ rules: '', roots: '/logs', extensions },
			{ registry, env: {} },
		);
		assert.equal(options.rules.length, 1);
		assert.deepEqual(options.rules[0].extensions, [...DEFAULT_EXTENSIONS]);
	}
	// Rule-level empty extension lists are still invalid.
	assert.throws(
		() =>
			parseConfig(
				{
					rules: JSON.stringify([{ paths: ['/logs'], extensions: [] }]),
				},
				{ registry, env: {} },
			),
		ConfigError,
	);
});

Deno.test('ParserRegistry routes extensions, explicit parser, fallback and custom plugins', () => {
	const registry = defaultRegistry();
	assert.equal(registry.resolve('.eml').id, 'eml_mime');
	assert.equal(registry.resolve('.log').id, 'plain_text');
	assert.equal(registry.resolve('.unknownext').id, 'plain_text');
	assert.equal(registry.resolve('.eml', 'plain_text').id, 'plain_text');

	const custom = new ParserRegistry();
	custom.register({
		id: 'custom_json',
		version: 3,
		extensions: ['.jsonl'],
		parse() {
			return {
				title: 'x',
				content: 'x',
				metadata: {},
				updatedAt: new Date(0).toISOString(),
			};
		},
	}, { fallback: true });
	assert.equal(custom.resolve('.jsonl').id, 'custom_json');
	assert.equal(custom.resolve('.whatever').id, 'custom_json');
	assert.equal(custom.resolve('.anything', 'custom_json').id, 'custom_json');
	assert.throws(() => custom.requireById('missing'));
});

Deno.test('parseConfig parses disabled_extensions and skip_gety_native_extensions', () => {
	const rules = JSON.stringify([
		{ name: 'logs', paths: ['/data/logs'], extensions: ['.log', '.txt'] },
	]);
	const disabled = parseConfig(
		{
			rules,
			disabled_extensions: '[".EML", "log"]',
			skip_gety_native_extensions: false,
		},
		{ registry: defaultRegistry(), env: {} },
	);
	assert.deepEqual(disabled.disabledExtensions, ['.eml', '.log']);
	assert.equal(disabled.skipGetyNativeExtensions, false);

	const comma = parseConfig(
		{
			rules,
			disabled_extensions: 'eml, .LOG',
			skip_gety_native_extensions: 'false',
		},
		{ registry: defaultRegistry(), env: {} },
	);
	assert.deepEqual(comma.disabledExtensions, ['.eml', '.log']);
	assert.equal(comma.skipGetyNativeExtensions, false);

	const defaults = parseConfig(
		{ rules },
		{ registry: defaultRegistry(), env: {} },
	);
	assert.deepEqual(defaults.disabledExtensions, []);
	assert.equal(defaults.skipGetyNativeExtensions, true);

	const checked = parseConfig(
		{ rules, disabled_extensions: '[]', skip_gety_native_extensions: 'true' },
		{ registry: defaultRegistry(), env: {} },
	);
	assert.deepEqual(checked.disabledExtensions, []);
	assert.equal(checked.skipGetyNativeExtensions, true);
});

Deno.test('isExtensionSuppressed honors disabled_extensions, wildcard and Gety native list', () => {
	assert.equal(GETY_NATIVE_EXTENSIONS.length, 17);
	for (const ext of GETY_NATIVE_EXTENSIONS) {
		assert.ok(ext.startsWith('.'));
	}
	assert.ok(GETY_NATIVE_EXTENSIONS.includes('.pdf'));
	assert.ok(GETY_NATIVE_EXTENSIONS.includes('.txt'));
	assert.equal(
		isExtensionSuppressed('.pdf', {
			disabledExtensions: [],
			skipGetyNativeExtensions: true,
		}),
		true,
	);
	assert.equal(
		isExtensionSuppressed('.txt', {
			disabledExtensions: [],
			skipGetyNativeExtensions: true,
		}),
		true,
	);
	assert.equal(
		isExtensionSuppressed('.log', {
			disabledExtensions: [],
			skipGetyNativeExtensions: true,
		}),
		false,
	);
	assert.equal(
		isExtensionSuppressed('.pdf', {
			disabledExtensions: [],
			skipGetyNativeExtensions: false,
		}),
		false,
	);
	assert.equal(
		isExtensionSuppressed('.txt', {
			disabledExtensions: [],
			skipGetyNativeExtensions: false,
		}),
		false,
	);
	assert.equal(
		isExtensionSuppressed('.eml', {
			disabledExtensions: ['.eml'],
			skipGetyNativeExtensions: false,
		}),
		true,
	);
	assert.equal(
		isExtensionSuppressed('.eml', {
			disabledExtensions: ['*'],
			skipGetyNativeExtensions: false,
		}),
		true,
	);
	assert.equal(
		isExtensionSuppressed('.log', {
			disabledExtensions: ['.eml'],
			skipGetyNativeExtensions: true,
		}),
		false,
	);
});

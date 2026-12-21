/**
 * Plain-text parser for .log/.conf/.cfg/.ini/.yaml/.toml/.json/.csv and any
 * unknown extension fallback. Input bytes are already bounded by the scanner.
 */

import {
	type FileParser,
	type ParsedFile,
	type ParserMeta,
	type ParserSource,
	sourceToBytes,
	throwIfAborted,
} from './mod.ts';
import { decodePlainText, formatBytes } from '../text.ts';

export const PLAIN_TEXT_VERSION = 1;

export const plainTextParser: FileParser = {
	id: 'plain_text',
	version: PLAIN_TEXT_VERSION,
	truncateMode: 'head_tail',
	extensions: [
		'.log',
		'.conf',
		'.cfg',
		'.ini',
		'.yaml',
		'.yml',
		'.toml',
		'.json',
		'.csv',
		'.txt',
	],
	async parse(source: ParserSource, meta: ParserMeta): Promise<ParsedFile> {
		const bytes = await sourceToBytes(source, meta.signal);
		throwIfAborted(meta.signal);
		const { text, charset } = decodePlainText(bytes);
		throwIfAborted(meta.signal);
		const notice = meta.truncated
			? `[文件超过单文件上限 ${
				formatBytes(meta.maxFileSizeBytes)
			}，仅保留头部 70% + 尾部 30% 摘录；原大小 ${
				formatBytes(meta.originalSize)
			}]\n\n`
			: '';
		const body = notice + text;
		return {
			title: meta.fileName,
			content: body,
			contentFormat: 'plaintext',
			updatedAt: new Date(meta.mtimeMs).toISOString(),
			metadata: {
				file_name: meta.fileName,
				extension: meta.extension,
				charset,
				parser: 'plain_text',
				truncated: meta.truncated,
				original_size: meta.originalSize,
			},
		};
	},
};

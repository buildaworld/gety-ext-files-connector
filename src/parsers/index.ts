/** Built-in parser registration. Add future formats here (or call register on registry). */

import { ParserRegistry } from './mod.ts';
import { plainTextParser } from './plain_text.ts';
import { emlMimeParser } from './eml_mime.ts';

export * from './mod.ts';
export { PLAIN_TEXT_VERSION, plainTextParser } from './plain_text.ts';
export { EML_MIME_VERSION, emlMimeParser, parseEmlBytes } from './eml_mime.ts';

export function defaultRegistry(): ParserRegistry {
	const registry = new ParserRegistry();
	registry.register(plainTextParser, { fallback: true });
	registry.register(emlMimeParser);
	return registry;
}

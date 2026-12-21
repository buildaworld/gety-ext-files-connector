// src/index.ts
import {
  Connector,
  del,
  upsert
} from "@gety-ai/connector-sdk";

// src/paths.ts
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
var CONNECTOR_ID = "gety-ext-files-connector";
function cleanRoot(value) {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (trimmed === "/" || trimmed === "\\") return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}
function resolveHomeDir(homeDir, env = Deno.env.toObject()) {
  const explicit = typeof homeDir === "string" ? cleanRoot(homeDir) : "";
  if (explicit !== "") return explicit;
  return cleanRoot(env.HOME ?? "") || cleanRoot(env.USERPROFILE ?? "");
}
function resolveDataDir(dataDir, homeDir, options = {}) {
  const explicit = typeof dataDir === "string" ? dataDir.trim() : "";
  if (explicit !== "") {
    return cleanRoot(resolve(explicit));
  }
  const env = options.env ?? Deno.env.toObject();
  const home = resolveHomeDir(homeDir, env);
  if (home === "") {
    throw new Error(
      "connector dataDir is empty and neither homeDir nor HOME/USERPROFILE is available"
    );
  }
  const connectorId = options.connectorId ?? CONNECTOR_ID;
  const platform = options.platform ?? Deno.build.os;
  let appData;
  if (platform === "windows") {
    const app = cleanRoot(env.APPDATA ?? "");
    appData = join(app || join(home, "AppData", "Roaming"), "ai.gety", "data");
  } else if (platform === "darwin") {
    appData = join(home, "Library", "Application Support", "ai.gety", "data");
  } else {
    appData = join(home, ".local", "share", "ai.gety", "data");
  }
  return join(appData, "connectors", "deno", connectorId, "data");
}
function expandHomePath(input, homeDir, env = Deno.env.toObject()) {
  if (input === "~") {
    const home = resolveHomeDir(homeDir, env);
    if (home === "") {
      throw new Error(
        "cannot expand ~: homeDir and HOME/USERPROFILE are empty"
      );
    }
    return home;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    const home = resolveHomeDir(homeDir, env);
    if (home === "") {
      throw new Error(
        "cannot expand ~: homeDir and HOME/USERPROFILE are empty"
      );
    }
    return join(home, input.slice(2));
  }
  return input;
}
function normalizeAbsolutePath(input, homeDir, env = Deno.env.toObject()) {
  const raw = expandHomePath(input.trim(), homeDir, env);
  if (raw === "" || !isAbsolute(raw)) {
    throw new Error(`scan path must be absolute or ~/...: ${input}`);
  }
  return cleanRoot(normalize(resolve(raw)));
}
function toPosixPath(value) {
  return value.split(sep).join("/").replace(/\\/g, "/");
}
function relativeInside(root, target) {
  const rel = relative(root, target);
  if (rel === "" || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    return null;
  }
  const posix = toPosixPath(rel);
  if (posix === ".." || posix.startsWith("../")) return null;
  return posix;
}
function pathInside(root, target) {
  const rel = relative(root, target);
  return rel === "" || !rel.startsWith("..") && !isAbsolute(rel);
}
function globToRegExp(glob) {
  let out = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  out += "$";
  return new RegExp(out);
}
function isExcludedPath(relativePath, isDirectory, patterns) {
  const posix = relativePath.replace(/\\/g, "/").replace(/^\/+/, "").replace(
    /\/+$/,
    ""
  );
  if (posix === "") return false;
  const segments = posix.split("/").filter(Boolean);
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (pattern === "") continue;
    if (pattern.endsWith("/")) {
      const p = pattern.replace(/\/+$/, "");
      if (p === "") continue;
      const rx2 = globToRegExp(p);
      if (segments.some((seg) => rx2.test(seg))) return true;
      continue;
    }
    if (!pattern.includes("/")) {
      const rx2 = globToRegExp(pattern);
      if (segments.some((seg) => rx2.test(seg))) return true;
      continue;
    }
    const rx = globToRegExp(pattern);
    if (rx.test(posix)) return true;
    if (isDirectory) {
      const prefix = segments.slice(0, -1).join("/");
      if (prefix !== "" && rx.test(prefix)) return true;
    }
  }
  return false;
}
function matchExtension(fileName, extensions) {
  const lower = fileName.toLowerCase();
  for (const ext of extensions) {
    const e = ext.toLowerCase();
    if (e === "*") return "*";
    if (e !== "" && lower.endsWith(e)) return e;
  }
  return null;
}
function safeFileName(fileName) {
  return fileName.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "").trim() || "untitled";
}

// src/config.ts
var DEFAULT_MAX_FILE_SIZE_KB = 2048;
var MAX_FILE_SIZE_KB = 8192;
var DEFAULT_MAX_FILES_PER_POLL = 2e3;
var MAX_FILES_PER_POLL = 1e5;
var DEFAULT_EXTENSIONS = [
  ".eml",
  ".log",
  ".conf",
  ".cfg",
  ".ini",
  ".yaml",
  ".yml",
  ".toml",
  ".json",
  ".csv"
];
var BUILTIN_EXCLUDE_PATTERNS = [
  ".git/",
  "node_modules/",
  "@eaDir/"
];
var GETY_NATIVE_EXTENSIONS = [
  ".txt",
  ".md",
  ".html",
  ".htm",
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".bmp",
  ".tif"
];
var ConfigError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
};
function asRecord(raw) {
  if (raw == null) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
    }
    throw new ConfigError("config must be a JSON object");
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("config must be an object");
  }
  return raw;
}
function parseNumberSetting(value, fallback, min, max) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
function parseBooleanSetting(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off"].includes(normalized)) return false;
  }
  return fallback;
}
function splitList(value, separators = /[\n,;]+/) {
  if (Array.isArray(value)) {
    return value.filter((x) => typeof x === "string").map((x) => x.trim()).filter(Boolean);
  }
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((x) => typeof x === "string").map((x) => x.trim()).filter(Boolean);
      }
    } catch {
    }
  }
  return trimmed.split(separators).map((x) => x.trim()).filter(Boolean);
}
function normalizeExtensions(values, context, allowEmpty = false) {
  const out = [];
  for (const raw of values) {
    let ext = raw.trim().toLowerCase();
    if (ext === "") continue;
    if (ext === "*") {
      if (!out.includes("*")) out.push("*");
      continue;
    }
    if (!ext.startsWith(".")) ext = "." + ext;
    if (/[\\/]/.test(ext) || ext.includes("\0")) {
      throw new ConfigError(`${context}: invalid extension "${raw}"`);
    }
    if (!out.includes(ext)) out.push(ext);
  }
  if (out.length === 0 && !allowEmpty) {
    throw new ConfigError(`${context}: extensions must not be empty`);
  }
  return out;
}
function parseRulesJson(value) {
  if (value == null) return null;
  if (typeof value !== "string") {
    if (Array.isArray(value)) return value;
    throw new ConfigError("rules must be a JSON array string");
  }
  const trimmed = value.trim();
  if (trimmed === "") return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new ConfigError(
      `rules is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.rules)) {
    return parsed.rules;
  }
  throw new ConfigError('rules must be a JSON array (or {"rules":[...]})');
}
function parseRule(rawRule, index, global, options) {
  if (!rawRule || typeof rawRule !== "object" || Array.isArray(rawRule)) {
    throw new ConfigError(`rules[${index}] must be an object`);
  }
  const record = rawRule;
  const name = typeof record.name === "string" && record.name.trim() !== "" ? record.name.trim() : `rule-${index + 1}`;
  const rawPaths = record.paths ?? null;
  const pathStrings = Array.isArray(rawPaths) ? rawPaths.filter((p) => typeof p === "string") : typeof rawPaths === "string" ? splitList(rawPaths, /[\n;]+/) : [];
  if (pathStrings.length === 0) {
    throw new ConfigError(
      `rules[${index}] (${name}): paths must contain at least one directory`
    );
  }
  const paths = [];
  for (const rawPath of pathStrings) {
    if (rawPath.trim() === "") continue;
    let normalized;
    try {
      normalized = normalizeAbsolutePath(rawPath, options.homeDir, options.env);
    } catch (error) {
      throw new ConfigError(
        `rules[${index}] (${name}): ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (!paths.includes(normalized)) paths.push(normalized);
  }
  if (paths.length === 0) {
    throw new ConfigError(
      `rules[${index}] (${name}): paths must contain at least one directory`
    );
  }
  const extensionsRaw = record.extensions !== void 0 ? splitList(record.extensions, /[\s,;]+/) : global.extensions;
  const extensions = normalizeExtensions(
    extensionsRaw,
    `rules[${index}] (${name})`
  );
  const excludeSource = record.exclude_patterns !== void 0 ? splitList(record.exclude_patterns, /[\n,;]+/) : global.excludePatterns;
  const excludePatterns = [...BUILTIN_EXCLUDE_PATTERNS];
  for (const pattern of excludeSource) {
    if (pattern !== "" && !excludePatterns.includes(pattern)) {
      excludePatterns.push(pattern);
    }
  }
  for (const pattern of excludePatterns) {
    try {
      globToRegExp(pattern.replace(/\/+$/, "") || pattern);
    } catch (error) {
      throw new ConfigError(
        `rules[${index}] (${name}): invalid exclude pattern "${pattern}": ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  const maxFileSizeKb = record.max_file_size_kb !== void 0 ? parseNumberSetting(
    record.max_file_size_kb,
    global.maxFileSizeKb,
    1,
    MAX_FILE_SIZE_KB
  ) : global.maxFileSizeKb;
  let parserId = null;
  if (record.parser !== void 0 && record.parser !== null) {
    const rawParser = String(record.parser).trim();
    if (rawParser !== "" && rawParser.toLowerCase() !== "auto") {
      if (options.registry && !options.registry.getById(rawParser)) {
        throw new ConfigError(
          `rules[${index}] (${name}): unknown parser "${rawParser}"; available: ${options.registry.list().map((p) => p.id).join(", ")}`
        );
      }
      parserId = rawParser;
    }
  }
  return { name, paths, extensions, excludePatterns, maxFileSizeKb, parserId };
}
function parseConfig(raw, options = {}) {
  const config = asRecord(raw);
  const globalMaxFileSizeKb = parseNumberSetting(
    config.max_file_size_kb,
    DEFAULT_MAX_FILE_SIZE_KB,
    1,
    MAX_FILE_SIZE_KB
  );
  const globalExtensionsRaw = config.extensions !== void 0 ? splitList(config.extensions, /[\s,;]+/) : [...DEFAULT_EXTENSIONS];
  const globalExtensions = normalizeExtensions(
    globalExtensionsRaw.length > 0 ? globalExtensionsRaw : [...DEFAULT_EXTENSIONS],
    "extensions"
  );
  const globalExcludePatterns = config.exclude_patterns !== void 0 ? splitList(config.exclude_patterns, /[\n,;]+/) : [];
  const maxFilesPerPoll = parseNumberSetting(
    config.max_files_per_poll,
    DEFAULT_MAX_FILES_PER_POLL,
    1,
    MAX_FILES_PER_POLL
  );
  const rawRules = parseRulesJson(config.rules);
  let rules;
  if (rawRules && rawRules.length > 0) {
    rules = rawRules.map(
      (r, idx) => parseRule(r, idx, {
        extensions: globalExtensions,
        excludePatterns: globalExcludePatterns,
        maxFileSizeKb: globalMaxFileSizeKb
      }, options)
    );
  } else {
    const roots = splitList(config.roots, /[\n,;]+/);
    if (roots.length === 0) {
      rules = [];
    } else {
      rules = [
        parseRule(
          {
            name: "default",
            paths: roots,
            extensions: config.extensions !== void 0 ? globalExtensions : [...DEFAULT_EXTENSIONS],
            exclude_patterns: globalExcludePatterns,
            max_file_size_kb: globalMaxFileSizeKb
          },
          0,
          {
            extensions: globalExtensions,
            excludePatterns: globalExcludePatterns,
            maxFileSizeKb: globalMaxFileSizeKb
          },
          options
        )
      ];
    }
  }
  const disabledExtensions = normalizeExtensions(
    splitList(config.disabled_extensions, /[\s,;]+/),
    "disabled_extensions",
    true
  );
  const skipGetyNativeExtensions = parseBooleanSetting(
    config.skip_gety_native_extensions,
    true
  );
  return {
    rules,
    maxFilesPerPoll,
    maxFileSizeKb: globalMaxFileSizeKb,
    disabledExtensions,
    skipGetyNativeExtensions
  };
}
function isExtensionSuppressed(extension, options) {
  const ext = extension.trim().toLowerCase();
  if (ext === "") return false;
  if (options.disabledExtensions.includes("*")) return true;
  if (options.disabledExtensions.includes(ext)) return true;
  return options.skipGetyNativeExtensions && GETY_NATIVE_EXTENSIONS.includes(ext);
}
function isPathSuppressed(normalizedPath, options) {
  const lower = normalizedPath.toLowerCase();
  if (options.disabledExtensions.includes("*")) return true;
  for (const ext of options.disabledExtensions) {
    if (ext !== "*" && lower.endsWith(ext)) return true;
  }
  if (options.skipGetyNativeExtensions) {
    for (const ext of GETY_NATIVE_EXTENSIONS) {
      if (lower.endsWith(ext)) return true;
    }
  }
  return false;
}

// src/parsers/mod.ts
var ParserLookupError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ParserLookupError";
  }
};
var ParserRegistry = class {
  byId = /* @__PURE__ */ new Map();
  byExtension = /* @__PURE__ */ new Map();
  fallbackParser = null;
  register(parser, options = {}) {
    if (this.byId.has(parser.id)) {
      throw new Error(`Duplicate parser id "${parser.id}"`);
    }
    this.byId.set(parser.id, parser);
    for (const rawExt of parser.extensions) {
      const ext = rawExt.trim().toLowerCase();
      if (ext === "" || ext === "*") continue;
      if (this.byExtension.has(ext)) {
        throw new Error(`Duplicate parser extension "${ext}" (${parser.id})`);
      }
      this.byExtension.set(ext, parser);
    }
    if (options.fallback) this.fallbackParser = parser;
    return this;
  }
  /** Set/replace the fallback for unknown extensions (normally plain_text). */
  setFallback(parser) {
    if (!this.byId.has(parser.id)) {
      throw new Error(`Fallback parser "${parser.id}" is not registered`);
    }
    this.fallbackParser = parser;
    return this;
  }
  getById(id) {
    return this.byId.get(id) ?? null;
  }
  requireById(id) {
    const parser = this.getById(id);
    if (!parser) {
      throw new ParserLookupError(
        `unknown parser "${id}"; available: ${[...this.byId.keys()].join(", ")}`
      );
    }
    return parser;
  }
  /** Explicit rule parser wins; otherwise extension map; otherwise fallback plain_text. */
  resolve(extension, explicitParserId) {
    if (explicitParserId && explicitParserId !== "auto") {
      return this.requireById(explicitParserId);
    }
    const ext = extension.toLowerCase();
    const byExt = this.byExtension.get(ext);
    if (byExt) return byExt;
    if (this.fallbackParser) return this.fallbackParser;
    throw new ParserLookupError(
      `no parser registered for extension "${extension}" and no fallback`
    );
  }
  list() {
    return [...this.byId.values()];
  }
};
function throwIfAborted(signal) {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
  }
}
async function sourceToBytes(source, signal) {
  if (source instanceof Uint8Array) {
    throwIfAborted(signal);
    return source;
  }
  const chunks = [];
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

// src/text.ts
var CHARSET_ALIASES = {
  "utf8": "utf-8",
  "utf-8": "utf-8",
  "unicode-1-1-utf-8": "utf-8",
  "gb2312": "gb18030",
  "gbk": "gb18030",
  "gb18030": "gb18030",
  "x-gbk": "gb18030",
  "cp936": "gb18030",
  "gb_2312-80": "gb18030",
  "iso-8859-1": "iso-8859-1",
  "latin1": "iso-8859-1",
  "latin-1": "iso-8859-1",
  "us-ascii": "iso-8859-1",
  "ascii": "iso-8859-1",
  "windows-1252": "windows-1252",
  "cp1252": "windows-1252",
  "big5": "big5",
  "utf-16le": "utf-16le",
  "utf-16be": "utf-16be"
};
function normalizeCharset(label) {
  if (!label) return null;
  const cleaned = label.trim().replace(/^["']|["']$/g, "").toLowerCase();
  if (cleaned === "") return null;
  return CHARSET_ALIASES[cleaned] ?? cleaned;
}
function tryDecode(bytes, label, fatal) {
  try {
    return new TextDecoder(label, { fatal }).decode(bytes);
  } catch {
    return null;
  }
}
function decodeBytes(bytes, charset) {
  if (bytes.length >= 3 && bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191) {
    return {
      text: new TextDecoder("utf-8").decode(bytes.subarray(3)),
      charset: "utf-8"
    };
  }
  if (bytes.length >= 2 && bytes[0] === 255 && bytes[1] === 254) {
    return {
      text: new TextDecoder("utf-16le").decode(bytes.subarray(2)),
      charset: "utf-16le"
    };
  }
  if (bytes.length >= 2 && bytes[0] === 254 && bytes[1] === 255) {
    return {
      text: new TextDecoder("utf-16be").decode(bytes.subarray(2)),
      charset: "utf-16be"
    };
  }
  const declared = normalizeCharset(charset);
  const attempts = [];
  if (declared) attempts.push(declared);
  for (const fallback of ["utf-8", "gb18030", "windows-1252"]) {
    if (!attempts.includes(fallback)) attempts.push(fallback);
  }
  for (const label of attempts) {
    const fatal = label !== "windows-1252";
    const text = tryDecode(bytes, label, fatal);
    if (text != null) return { text, charset: label };
  }
  return { text: new TextDecoder("utf-8").decode(bytes), charset: "utf-8" };
}
function decodePlainText(bytes) {
  const result = decodeBytes(bytes);
  return { text: cleanText(result.text), charset: result.charset };
}
function cleanText(input) {
  let text = input.replace(/\r\n?/g, "\n");
  text = text.replace(/\u0000/g, "");
  text = text.replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  text = text.replace(/[ \t]+\n/g, "\n");
  text = text.replace(/\n{4,}/g, "\n\n\n");
  return text.trim();
}
var BLOCK_CLOSE_RE = /<\/(?:p|div|section|article|header|footer|main|aside|nav|blockquote|pre|table|tr|h[1-6]|ul|ol|dl|dt|dd|form|fieldset)\s*>/gi;
var BLOCK_OPEN_RE = /<(?:br|hr|p|div|section|article|header|footer|main|aside|nav|blockquote|pre|table|tr|h[1-6]|ul|ol|dl|dt|dd|form|fieldset)\b[^>]*>/gi;
function decodeHtmlEntities(text) {
  const named = {
    nbsp: " ",
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    mdash: "\u2014",
    ndash: "\u2013",
    hellip: "\u2026",
    copy: "\xA9",
    reg: "\xAE",
    trade: "\u2122"
  };
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi,
    (match, body) => {
      const key = body.toLowerCase();
      if (key.startsWith("#x")) {
        const code = parseInt(body.slice(2), 16);
        if (Number.isFinite(code) && code > 0 && code <= 1114111) {
          return String.fromCodePoint(code);
        }
        return match;
      }
      if (key.startsWith("#")) {
        const code = parseInt(body.slice(1), 10);
        if (Number.isFinite(code) && code > 0 && code <= 1114111) {
          return String.fromCodePoint(code);
        }
        return match;
      }
      return named[key] ?? match;
    }
  );
}
function stripInlineDataUris(text) {
  return text.replace(
    /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.=+-]+)*;base64,[A-Za-z0-9+/=\s]+/gi,
    "[inline-data-omitted]"
  );
}
function collapseLongBase64(text) {
  return text.replace(
    /(?<![/:._-])[A-Za-z0-9+/]{256,}={0,2}/g,
    "[base64-omitted]"
  );
}
function looksLikeHtml(text) {
  if (/<!doctype\s+html\b|<html[\s>]|<body[\s>]|<img\b/i.test(text)) {
    return true;
  }
  const pairRe = /<(p|div|table|tr|td|ul|ol|li|h[1-6]|blockquote|section|article|span)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  let pairs = 0;
  while (pairRe.exec(text) !== null) {
    pairs += 1;
    if (pairs >= 2) return true;
  }
  return false;
}
function htmlToText(html) {
  let text = stripInlineDataUris(html);
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ");
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ");
  text = text.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, " ");
  text = text.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, " ");
  text = text.replace(/<template\b[^>]*>[\s\S]*?<\/template\s*>/gi, " ");
  text = text.replace(BLOCK_CLOSE_RE, "\n");
  text = text.replace(BLOCK_OPEN_RE, "\n");
  text = text.replace(/<[^>]+>/g, "");
  text = text.replace(/<[a-zA-Z!/?][^>]*$/, "");
  text = decodeHtmlEntities(text);
  text = text.replace(/\u00a0/g, " ");
  text = text.replace(/[ \t]+/g, " ");
  text = text.replace(/ *\n */g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// src/parsers/plain_text.ts
var PLAIN_TEXT_VERSION = 1;
var plainTextParser = {
  id: "plain_text",
  version: PLAIN_TEXT_VERSION,
  truncateMode: "head_tail",
  extensions: [
    ".log",
    ".conf",
    ".cfg",
    ".ini",
    ".yaml",
    ".yml",
    ".toml",
    ".json",
    ".csv",
    ".txt"
  ],
  async parse(source, meta) {
    const bytes = await sourceToBytes(source, meta.signal);
    throwIfAborted(meta.signal);
    const { text, charset } = decodePlainText(bytes);
    throwIfAborted(meta.signal);
    const notice = meta.truncated ? `[\u6587\u4EF6\u8D85\u8FC7\u5355\u6587\u4EF6\u4E0A\u9650 ${formatBytes(meta.maxFileSizeBytes)}\uFF0C\u4EC5\u4FDD\u7559\u5934\u90E8 70% + \u5C3E\u90E8 30% \u6458\u5F55\uFF1B\u539F\u5927\u5C0F ${formatBytes(meta.originalSize)}]

` : "";
    const body = notice + text;
    return {
      title: meta.fileName,
      content: body,
      contentFormat: "plaintext",
      updatedAt: new Date(meta.mtimeMs).toISOString(),
      metadata: {
        file_name: meta.fileName,
        extension: meta.extension,
        charset,
        parser: "plain_text",
        truncated: meta.truncated,
        original_size: meta.originalSize
      }
    };
  }
};

// src/parsers/eml_mime.ts
var EML_MIME_VERSION = 2;
var MAX_MIME_DEPTH = 12;
function latin1String(bytes) {
  const chunk = 32768;
  let out = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return out;
}
function bytesFromLatin1(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i) & 255;
  }
  return out;
}
var B64 = new Int16Array(256).fill(-1);
var B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
for (let i = 0; i < B64_ALPHABET.length; i += 1) {
  B64[B64_ALPHABET.charCodeAt(i)] = i;
}
function decodeBase64Bytes(input) {
  const bytes = typeof input === "string" ? bytesFromLatin1(input) : input;
  const out = new Uint8Array(Math.ceil(bytes.length * 3 / 4) + 3);
  let written = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === 61) continue;
    const value = B64[b];
    if (value < 0) continue;
    buffer = (buffer << 6 | value) & 16777215;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written++] = buffer >> bits & 255;
    }
  }
  return out.subarray(0, written);
}
function decodeQuotedPrintable(input) {
  const out = new Uint8Array(input.length);
  let written = 0;
  const hex = (b) => {
    if (b >= 48 && b <= 57) return b - 48;
    if (b >= 65 && b <= 70) return b - 65 + 10;
    if (b >= 97 && b <= 102) return b - 97 + 10;
    return -1;
  };
  for (let i = 0; i < input.length; i += 1) {
    const b = input[i];
    if (b !== 61) {
      out[written++] = b;
      continue;
    }
    if (input[i + 1] === 13 && input[i + 2] === 10) {
      i += 2;
      continue;
    }
    if (input[i + 1] === 10) {
      i += 1;
      continue;
    }
    const hi = hex(input[i + 1] ?? 0);
    const lo = hex(input[i + 2] ?? 0);
    if (hi >= 0 && lo >= 0) {
      out[written++] = hi << 4 | lo;
      i += 2;
    } else {
      out[written++] = b;
    }
  }
  return out.subarray(0, written);
}
function estimateDecodedSize(body, encoding) {
  if (encoding === "base64") {
    let dataChars = 0;
    let padding = 0;
    for (const b of body) {
      if (b === 61) padding += 1;
      else if (B64[b] >= 0) dataChars += 1;
    }
    return Math.max(0, Math.floor(dataChars * 3 / 4) - padding);
  }
  if (encoding === "quoted-printable") {
    let size = 0;
    for (let i = 0; i < body.length; i += 1) {
      const b = body[i];
      if (b !== 61) {
        size += 1;
        continue;
      }
      if (body[i + 1] === 13 && body[i + 2] === 10) {
        i += 2;
      } else if (body[i + 1] === 10) {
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
function decodeTransfer(body, encoding) {
  const enc = encoding.trim().toLowerCase();
  if (enc === "base64") return decodeBase64Bytes(body);
  if (enc === "quoted-printable") return decodeQuotedPrintable(body);
  return body;
}
function splitHeaderBody(bytes) {
  for (let i = 0; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 10 && bytes[i + 1] === 10) {
      return {
        header: bytes.subarray(0, i),
        body: bytes.subarray(i + 2)
      };
    }
    if (bytes[i] === 13 && bytes[i + 1] === 13 && i + 2 < bytes.length && bytes[i + 2] === 10) {
      return {
        header: bytes.subarray(0, i),
        body: bytes.subarray(i + 3)
      };
    }
    if (i + 3 < bytes.length && bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return {
        header: bytes.subarray(0, i),
        body: bytes.subarray(i + 4)
      };
    }
  }
  return { header: bytes, body: new Uint8Array(0) };
}
function decodeEncodedWord(charset, encoding, text) {
  try {
    let bytes;
    if (encoding.toLowerCase() === "b") {
      bytes = decodeBase64Bytes(text);
    } else {
      const withPlus = text.replace(/_/g, " ");
      const out = new Uint8Array(withPlus.length);
      let written = 0;
      for (let i = 0; i < withPlus.length; i += 1) {
        if (withPlus[i] === "=" && i + 2 < withPlus.length) {
          const h = parseInt(withPlus.slice(i + 1, i + 3), 16);
          if (Number.isFinite(h)) {
            out[written++] = h;
            i += 2;
            continue;
          }
        }
        out[written++] = withPlus.charCodeAt(i) & 255;
      }
      bytes = out.subarray(0, written);
    }
    return decodeBytes(bytes, charset).text;
  } catch {
    return null;
  }
}
function decodeEncodedWords(value) {
  if (!value.includes("=?")) return value;
  const pattern = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;
  const pieces = [];
  let last = 0;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    if (match.index > last) {
      pieces.push({ raw: value.slice(last, match.index), decoded: null });
    }
    pieces.push({
      raw: match[0],
      decoded: decodeEncodedWord(match[1], match[2], match[3])
    });
    last = match.index + match[0].length;
  }
  if (last < value.length) {
    pieces.push({ raw: value.slice(last), decoded: null });
  }
  let out = "";
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i];
    if (piece.decoded != null) {
      out += piece.decoded;
      continue;
    }
    const prev = pieces[i - 1];
    const next = pieces[i + 1];
    if (/^[ \t\r\n]+$/.test(piece.raw) && prev?.decoded != null && next?.decoded != null) {
      continue;
    }
    out += piece.raw;
  }
  return out;
}
function parseHeaderBlock(headerBytes) {
  const text = decodeBytes(headerBytes).text.replace(/\r\n?/g, "\n");
  const headers = {};
  let currentKey = null;
  let currentValue = "";
  const commit = () => {
    if (currentKey == null) return;
    const key = currentKey.toLowerCase();
    if (!headers[key]) headers[key] = [];
    headers[key].push(decodeEncodedWords(currentValue.trim()));
    currentKey = null;
    currentValue = "";
  };
  for (const line of text.split("\n")) {
    if (/^[ \t]/.test(line)) {
      if (currentKey != null) currentValue += " " + line.trim();
      continue;
    }
    commit();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    currentKey = line.slice(0, colon).trim();
    currentValue = line.slice(colon + 1).trim();
  }
  commit();
  return headers;
}
function firstHeader(headers, name) {
  return headers[name.toLowerCase()]?.[0] ?? "";
}
function parseHeaderParams(value) {
  const parts = [];
  let current = "";
  let quote = false;
  let escape = false;
  for (const ch of value) {
    if (quote) {
      current += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') quote = false;
      continue;
    }
    if (ch === '"') {
      quote = true;
      current += ch;
    } else if (ch === ";") {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  const main = (parts.shift() ?? "").trim().toLowerCase();
  const params = {};
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    let val = part.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    params[key] = val;
  }
  const extendedName = params["filename*"] ?? params["name*"];
  if (extendedName) {
    const m = /^([^']*)'[^']*'(.*)$/.exec(extendedName);
    if (m) {
      try {
        const percent = m[2].replace(
          /%([0-9a-fA-F]{2})/g,
          (_, h) => String.fromCharCode(parseInt(h, 16))
        );
        params.filename = decodeBytes(
          Uint8Array.from(percent, (c) => c.charCodeAt(0)),
          m[1] || "utf-8"
        ).text;
      } catch {
        params.filename = extendedName;
      }
    }
  }
  for (const key of ["filename", "name"]) {
    if (params[key]?.includes("=?")) {
      params[key] = decodeEncodedWords(params[key]);
    }
  }
  return { main, params };
}
function splitMultipartBody(body, boundary, signal) {
  const text = latin1String(body);
  const lines = text.split(/(?<=\n)/);
  const delimiter = `--${boundary}`;
  const closing = `${delimiter}--`;
  const parts = [];
  let current = null;
  let found = false;
  let count = 0;
  for (const line of lines) {
    if ((count += 1) % 1e3 === 0) throwIfAborted(signal);
    const stripped = line.replace(/\r?\n$/, "").replace(/[ \t]+$/, "");
    if (stripped === delimiter || stripped === closing) {
      found = true;
      if (current != null) parts.push(bytesFromLatin1(current.join("")));
      current = stripped === closing ? null : [];
      if (stripped === closing) break;
      continue;
    }
    if (current != null) current.push(line);
  }
  if (found && current != null && current.length > 0) {
    parts.push(bytesFromLatin1(current.join("")));
  }
  return parts;
}
function parseMimeEntity(bytes, timeoutSignal, depth = 0) {
  throwIfAborted(timeoutSignal);
  const { header, body } = splitHeaderBody(bytes);
  const headers = parseHeaderBlock(header);
  const ct = parseHeaderParams(
    firstHeader(headers, "content-type") || "text/plain"
  );
  const dispositionRaw = firstHeader(headers, "content-disposition");
  const cd = dispositionRaw ? parseHeaderParams(dispositionRaw) : { main: "", params: {} };
  const contentType = ct.main.includes("/") ? ct.main : "text/plain";
  const filename = cd.params.filename ?? ct.params.name ?? null;
  const part = {
    headers,
    contentType,
    params: ct.params,
    disposition: cd.main,
    filename,
    encoding: (firstHeader(headers, "content-transfer-encoding") || "7bit").toLowerCase(),
    body,
    children: []
  };
  if (contentType.startsWith("multipart/") && ct.params.boundary && depth < MAX_MIME_DEPTH) {
    const chunks = splitMultipartBody(body, ct.params.boundary, timeoutSignal);
    part.children = chunks.map(
      (chunk) => parseMimeEntity(chunk, timeoutSignal, depth + 1)
    );
    part.body = null;
  }
  return part;
}
function collectMime(part, state, signal) {
  throwIfAborted(signal);
  state.partIndex += 1;
  if (part.children.length > 0) {
    for (const child of part.children) collectMime(child, state, signal);
    return;
  }
  const body = part.body ?? new Uint8Array(0);
  const isText = part.contentType === "text/plain" || part.contentType === "text/html";
  const isAttachment = part.disposition === "attachment" || part.filename != null;
  if (isAttachment) {
    state.attachments.push({
      filename: part.filename || `attachment-${state.partIndex}.${part.contentType.split("/")[1] || "bin"}`,
      mime: part.contentType,
      size: estimateDecodedSize(body, part.encoding),
      sourcePart: state.partIndex
    });
    return;
  }
  if (!isText) return;
  const decodedBytes = decodeTransfer(body, part.encoding);
  const charset = part.params.charset;
  const decoded = decodeBytes(decodedBytes, charset).text;
  if (part.contentType === "text/html") {
    const cleaned = htmlToText(decoded);
    if (cleaned !== "") state.html.push(cleaned);
  } else {
    const cleaned = looksLikeHtml(decoded) ? htmlToText(decoded) : cleanText(stripInlineDataUris(decoded));
    if (cleaned !== "") state.plain.push(cleaned);
  }
}
function parseEmlBytes(bytes, meta) {
  throwIfAborted(meta.signal);
  const root = parseMimeEntity(bytes, meta.signal, 0);
  const state = {
    plain: [],
    html: [],
    attachments: [],
    partIndex: 0
  };
  collectMime(root, state, meta.signal);
  const cleanHeader = (name) => cleanText(
    collapseLongBase64(stripInlineDataUris(firstHeader(root.headers, name)))
  );
  const subject = cleanHeader("subject");
  const from = cleanHeader("from");
  const to = cleanHeader("to");
  const cc = cleanHeader("cc");
  const dateRaw = cleanHeader("date");
  const messageId = cleanHeader("message-id");
  let body = "";
  let bodySource = "none";
  if (state.plain.length > 0) {
    body = state.plain.join("\n\n");
    bodySource = "text/plain";
  } else if (state.html.length > 0) {
    body = state.html.join("\n\n");
    bodySource = "text/html";
  }
  body = collapseLongBase64(stripInlineDataUris(body));
  const notice = meta.truncated ? `[\u90AE\u4EF6\u6587\u4EF6\u8D85\u8FC7\u5355\u6587\u4EF6\u4E0A\u9650 ${formatBytes(meta.maxFileSizeBytes)}\uFF0C\u4EC5\u89E3\u6790\u5934\u90E8\u6458\u5F55\uFF08\u4E0D\u8BFB\u53D6\u5C3E\u90E8\u9644\u4EF6\u533A\uFF09\uFF1B\u539F\u5927\u5C0F ${formatBytes(meta.originalSize)}\uFF0C\u6B63\u6587\u6216\u9644\u4EF6\u53EF\u80FD\u4E0D\u5B8C\u6574]

` : "";
  const title = subject || meta.fileName;
  const attachmentLines = state.attachments.map(
    (a) => `  - ${collapseLongBase64(stripInlineDataUris(a.filename))}\uFF08${a.mime}\uFF0C\u7EA6 ${formatBytes(a.size)}\uFF09`
  );
  const attachmentSummary = state.attachments.map(
    (a) => `${collapseLongBase64(stripInlineDataUris(a.filename))} (${a.mime}, ${formatBytes(a.size)})`
  ).join("; ");
  const md = [`# ${title}`];
  const headerLines = [];
  if (subject) headerLines.push(`- \u4E3B\u9898\uFF1A${subject}`);
  if (from) headerLines.push(`- \u53D1\u4EF6\u4EBA\uFF1A${from}`);
  if (to) headerLines.push(`- \u6536\u4EF6\u4EBA\uFF1A${to}`);
  if (cc) headerLines.push(`- \u6284\u9001\uFF1A${cc}`);
  if (dateRaw) headerLines.push(`- \u65E5\u671F\uFF1A${dateRaw}`);
  if (messageId) headerLines.push(`- Message-ID\uFF1A${messageId}`);
  if (attachmentLines.length > 0) {
    headerLines.push(`- \u9644\u4EF6\uFF08${attachmentLines.length} \u4E2A\uFF09\uFF1A`);
    headerLines.push(...attachmentLines);
  }
  md.push(
    ...headerLines,
    "",
    "---",
    "",
    notice + (body || "\uFF08\u672A\u627E\u5230\u53EF\u8BFB\u6B63\u6587\uFF09")
  );
  const parsedDate = dateRaw ? new Date(dateRaw) : null;
  const updatedAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : new Date(meta.mtimeMs).toISOString();
  return {
    title,
    content: md.join("\n"),
    contentFormat: "markdown",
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
      parser: "eml_mime",
      truncated: meta.truncated,
      original_size: meta.originalSize
    }
  };
}
var emlMimeParser = {
  id: "eml_mime",
  version: EML_MIME_VERSION,
  extensions: [".eml"],
  // Emails are head-centric; tail bytes are usually binary attachments. Reading
  // head only also prevents tail Base64 from being stitched onto a text part
  // that was cut mid-stream by the size cap.
  truncateMode: "head_only",
  async parse(source, meta) {
    const bytes = await sourceToBytes(source, meta.signal);
    throwIfAborted(meta.signal);
    return parseEmlBytes(bytes, meta);
  }
};

// src/parsers/index.ts
function defaultRegistry() {
  const registry = new ParserRegistry();
  registry.register(plainTextParser, { fallback: true });
  registry.register(emlMimeParser);
  return registry;
}

// src/scanner.ts
import { join as join2, normalize as normalize2, resolve as resolve2 } from "node:path";
function docIdForPath(normalizedPath) {
  const bytes = new TextEncoder().encode(normalizedPath);
  return crypto.subtle.digest("SHA-256", bytes).then((digest) => {
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `extfile:${hex}`;
  });
}
function logWarning(logger, message) {
  logger(`gety_ext_files: ${message}`);
}
function resolveFileExtension(fileName, matched) {
  if (matched !== "*") return matched;
  const lower = fileName.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0 || dot === lower.length - 1) return "*";
  return lower.slice(dot);
}
function resolveRuleParser(rule, extension, registry) {
  return registry.resolve(extension, rule.parserId);
}
async function walkRoot(rule, rootPath, registry, options, candidates, ruleIndex, signal, logger, stats) {
  const visit = async (dirAbs, relDir) => {
    throwIfAborted(signal);
    const entries = [];
    for await (const entry of Deno.readDir(dirAbs)) {
      throwIfAborted(signal);
      entries.push(entry);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      throwIfAborted(signal);
      const relPath = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      const absPath = join2(dirAbs, entry.name);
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
      const extension = resolveFileExtension(entry.name, matched);
      if (isExtensionSuppressed(extension, options)) continue;
      let stat;
      try {
        stat = await Deno.stat(absPath);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        throw error;
      }
      if (!stat.isFile) continue;
      const normalizedPath = normalize2(resolve2(absPath));
      if (!pathInside(rootPath, normalizedPath)) {
        logWarning(logger, `skipping path outside configured root: ${absPath}`);
        continue;
      }
      const relativePath = relativeInside(rootPath, normalizedPath);
      if (relativePath == null) continue;
      if (candidates.has(normalizedPath)) continue;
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
        parser
      });
    }
  };
  await visit(rootPath, "");
}
async function discoverFiles(options, registry, context) {
  const logger = context.logger ?? ((m) => console.warn(m));
  const signal = context.signal;
  const candidates = /* @__PURE__ */ new Map();
  const configuredRoots = [];
  const completeRoots = /* @__PURE__ */ new Set();
  const missingRoots = [];
  const incompleteRoots = [];
  const stats = { skippedSymlinks: 0 };
  for (let ruleIndex = 0; ruleIndex < options.rules.length; ruleIndex += 1) {
    const rule = options.rules[ruleIndex];
    for (const rawRoot of rule.paths) {
      throwIfAborted(signal);
      let rootPath;
      try {
        rootPath = normalizeAbsolutePath(rawRoot, context.homeDir, context.env);
      } catch (error) {
        logWarning(
          logger,
          `rule "${rule.name}" skips invalid path "${rawRoot}": ${error instanceof Error ? error.message : String(error)}`
        );
        continue;
      }
      if (!configuredRoots.includes(rootPath)) configuredRoots.push(rootPath);
      let info;
      try {
        info = await Deno.stat(rootPath);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.PermissionDenied || error instanceof Deno.errors.NotADirectory) {
          if (!missingRoots.includes(rootPath)) missingRoots.push(rootPath);
          logWarning(
            logger,
            `rule "${rule.name}" path unavailable (kept indexed files untouched): ${rootPath}`
          );
          continue;
        }
        throw error;
      }
      if (!info.isDirectory) {
        if (!missingRoots.includes(rootPath)) missingRoots.push(rootPath);
        logWarning(
          logger,
          `rule "${rule.name}" path is not a directory: ${rootPath}`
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
          stats
        );
        completeRoots.add(rootPath);
      } catch (error) {
        if (signal.aborted) throw error;
        if (!incompleteRoots.includes(rootPath)) incompleteRoots.push(rootPath);
        logWarning(
          logger,
          `rule "${rule.name}" walk incomplete (files under this root will not be tombstoned): ${rootPath}: ${error instanceof Error ? error.message : String(error)}`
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
    skippedSymlinks: stats.skippedSymlinks
  };
}
async function readRange(file, offset, length, signal) {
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
async function readBoundedFile(candidate, signal) {
  throwIfAborted(signal);
  const maxBytes = candidate.maxFileSizeKb * 1024;
  let file;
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
      const bytes2 = await readRange(file, 0, size, signal);
      return {
        bytes: bytes2,
        truncated: false,
        originalSize: size,
        maxFileSizeBytes: maxBytes
      };
    }
    if (candidate.parser.truncateMode === "head_only") {
      const head2 = await readRange(file, 0, maxBytes, signal);
      throwIfAborted(signal);
      return {
        bytes: head2,
        truncated: true,
        originalSize: size,
        maxFileSizeBytes: maxBytes
      };
    }
    const headLen = Math.max(1, Math.floor(maxBytes * 0.7));
    const tailLen = Math.max(0, maxBytes - headLen);
    const head = await readRange(file, 0, headLen, signal);
    throwIfAborted(signal);
    const tail = tailLen > 0 ? await readRange(file, Math.max(0, size - tailLen), tailLen, signal) : new Uint8Array(0);
    throwIfAborted(signal);
    const omitted = Math.max(0, size - head.byteLength - tail.byteLength);
    const marker = `

[TRUNCATED_BY_GETY_EXT_FILES: omitted ${omitted} bytes; original size ${size} bytes]

`;
    const markerBytes = new TextEncoder().encode(marker);
    const bytes = new Uint8Array(
      head.byteLength + markerBytes.byteLength + tail.byteLength
    );
    bytes.set(head, 0);
    bytes.set(markerBytes, head.byteLength);
    bytes.set(tail, head.byteLength + markerBytes.byteLength);
    return {
      bytes,
      truncated: true,
      originalSize: size,
      maxFileSizeBytes: maxBytes
    };
  } finally {
    try {
      file.close();
    } catch {
    }
  }
}
function parserMetaFor(candidate, bounded, signal) {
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
    signal
  };
}
function buildWireDoc(candidate, parsed, docId, truncated, originalSize) {
  const docType = candidate.extension === "*" ? "file" : `file:${candidate.extension.replace(/^\./, "")}`;
  const metadata = {};
  for (const [key, value] of Object.entries(parsed.metadata ?? {})) {
    metadata[key] = Array.isArray(value) ? value.join(", ") : value;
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
      truncated
    }
  );
  metadata.truncated_summary = truncated ? `truncated from ${formatBytes(originalSize)} to ${formatBytes(candidate.maxFileSizeKb * 1024)} excerpt` : "";
  return {
    id: docId,
    title: parsed.title || candidate.fileName,
    content: parsed.content,
    content_format: parsed.contentFormat === "markdown" ? "markdown" : "plaintext",
    metadata,
    doc_updated_at: parsed.updatedAt || new Date(candidate.mtimeMs).toISOString(),
    parent_id: null,
    hide_from_search: false,
    doc_type: docType,
    original_file_size: originalSize
  };
}

// src/state.ts
import { DatabaseSync } from "node:sqlite";
import { dirname, join as join3 } from "node:path";
var STATE_VERSION = 2;
function stateDbPath(dataDir) {
  return join3(dataDir, "state.sqlite");
}
function resolveStateDbPath(dataDir, homeDir, options = {}) {
  const dir = resolveDataDir(dataDir, homeDir, options);
  return stateDbPath(dir);
}
function parseConnectorState(raw) {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw;
  if (record.version !== STATE_VERSION) return null;
  const generation = typeof record.generation === "string" && record.generation !== "" ? record.generation : null;
  return {
    version: STATE_VERSION,
    generation,
    cursor: record.cursor && typeof record.cursor === "object" ? record.cursor : null
  };
}
function makeConnectorState(generation, cursor) {
  return { version: STATE_VERSION, generation, cursor };
}
var SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS files (
	normalized_path TEXT PRIMARY KEY,
	root_path TEXT NOT NULL,
	relative_path TEXT NOT NULL,
	file_name TEXT NOT NULL,
	rule_name TEXT NOT NULL,
	mtime_ms INTEGER NOT NULL,
	size INTEGER NOT NULL,
	parser_id TEXT NOT NULL,
	parser_version INTEGER NOT NULL,
	max_file_size_kb INTEGER NOT NULL,
	doc_id TEXT NOT NULL,
	deleted INTEGER NOT NULL DEFAULT 0,
	indexed_at INTEGER NOT NULL,
	reconciled_marker TEXT,
	pending_marker TEXT
);
CREATE INDEX IF NOT EXISTS idx_files_root ON files(root_path);
CREATE INDEX IF NOT EXISTS idx_files_deleted ON files(deleted);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`;
function rowToRecord(row) {
  return {
    normalizedPath: String(row.normalized_path ?? ""),
    rootPath: String(row.root_path ?? ""),
    relativePath: String(row.relative_path ?? ""),
    fileName: String(row.file_name ?? ""),
    ruleName: String(row.rule_name ?? ""),
    mtimeMs: Number(row.mtime_ms ?? 0),
    size: Number(row.size ?? 0),
    parserId: String(row.parser_id ?? ""),
    parserVersion: Number(row.parser_version ?? 0),
    maxFileSizeKb: Number(row.max_file_size_kb ?? 0),
    docId: String(row.doc_id ?? ""),
    deleted: Number(row.deleted ?? 0) !== 0,
    indexedAt: Number(row.indexed_at ?? 0),
    reconciledMarker: row.reconciled_marker == null ? null : String(row.reconciled_marker),
    pendingMarker: row.pending_marker == null ? null : String(row.pending_marker)
  };
}
var StateStore = class {
  path;
  db;
  closed = false;
  constructor(path) {
    this.path = path;
    try {
      Deno.mkdirSync(dirname(path), { recursive: true });
    } catch {
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA_SQL);
    const columns = this.db.prepare("PRAGMA table_info(files)").all();
    const names = new Set(columns.map((column) => String(column.name)));
    if (!names.has("reconciled_marker")) {
      this.db.exec("ALTER TABLE files ADD COLUMN reconciled_marker TEXT");
    }
    if (!names.has("pending_marker")) {
      this.db.exec("ALTER TABLE files ADD COLUMN pending_marker TEXT");
    }
    try {
      Deno.chmodSync(path, 384);
    } catch {
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
  getMeta(key) {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(
      key
    );
    return row == null ? null : String(row.value ?? "");
  }
  setMeta(key, value) {
    this.db.prepare(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(key, value);
  }
  getGeneration() {
    const value = this.getMeta("generation");
    return value && value !== "" ? value : null;
  }
  /** True when a reconciling re-index pass has not yet covered every file. */
  isReconcilePending() {
    return this.getMeta("reconcile_pending") === "1";
  }
  setReconcilePending(pending) {
    if (pending) {
      this.setMeta("reconcile_pending", "1");
    } else {
      this.db.prepare("DELETE FROM meta WHERE key = ?").run(
        "reconcile_pending"
      );
    }
  }
  getReconcileMarker() {
    const value = this.getMeta("reconcile_marker");
    return value && value !== "" ? value : null;
  }
  /**
   * Start a reconciling pass: persist its marker and clear per-row markers so
   * every live file is re-emitted once. A crash/abort mid-pass restarts the
   * pass cleanly on the next poll.
   */
  beginReconcile(marker) {
    this.setMeta("reconcile_marker", marker);
    this.setMeta("reconcile_pending", "1");
    this.db.prepare(
      "UPDATE files SET reconciled_marker = NULL, pending_marker = NULL"
    ).run();
  }
  /**
   * Resolve the rows emitted by the previous reconcile poll. If Gety persisted
   * that poll's state (acknowledged), its rows count as delivered for this
   * pass; otherwise clear their inflight markers so they are re-emitted.
   */
  resolveInflightReconcile(marker, acknowledged) {
    if (acknowledged) {
      this.db.prepare(
        "UPDATE files SET reconciled_marker = ?, pending_marker = NULL WHERE pending_marker = ?"
      ).run(marker, marker);
    } else {
      this.db.prepare("UPDATE files SET pending_marker = NULL").run();
    }
  }
  finishReconcile() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "UPDATE files SET reconciled_marker = NULL, pending_marker = NULL"
      ).run();
      this.db.prepare(
        "DELETE FROM meta WHERE key IN ('reconcile_pending', 'reconcile_marker')"
      ).run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  nextGeneration() {
    const generation = crypto.randomUUID();
    this.setMeta("generation", generation);
    return generation;
  }
  /** Number of live (non-tombstone) rows. */
  liveCount() {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM files WHERE deleted = 0"
    ).get();
    return Number(row?.n ?? 0);
  }
  allRows() {
    const rows = this.db.prepare("SELECT * FROM files").all();
    return rows.map(rowToRecord);
  }
  getRow(normalizedPath) {
    const row = this.db.prepare("SELECT * FROM files WHERE normalized_path = ?").get(
      normalizedPath
    );
    return row == null ? null : rowToRecord(row);
  }
  tombstones() {
    const rows = this.db.prepare("SELECT * FROM files WHERE deleted = 1").all();
    return rows.map(rowToRecord);
  }
  /** Deletes acknowledged tombstones; call only when lastState matches generation. */
  purgeAcknowledgedTombstones() {
    const result = this.db.prepare("DELETE FROM files WHERE deleted = 1").run();
    return Number(result.changes ?? 0);
  }
  /**
   * Atomically apply changed rows and new tombstones.
   * Upserts clear deleted=0 (a re-appearing file is live again).
   */
  applyChanges(upserts, tombstonePaths) {
    const upsertStmt = this.db.prepare(`
			INSERT INTO files (
				normalized_path, root_path, relative_path, file_name, rule_name,
				mtime_ms, size, parser_id, parser_version, max_file_size_kb,
				doc_id, deleted, indexed_at, reconciled_marker, pending_marker
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
			ON CONFLICT(normalized_path) DO UPDATE SET
				root_path = excluded.root_path,
				relative_path = excluded.relative_path,
				file_name = excluded.file_name,
				rule_name = excluded.rule_name,
				mtime_ms = excluded.mtime_ms,
				size = excluded.size,
				parser_id = excluded.parser_id,
				parser_version = excluded.parser_version,
				max_file_size_kb = excluded.max_file_size_kb,
				doc_id = excluded.doc_id,
				deleted = 0,
				indexed_at = excluded.indexed_at,
				reconciled_marker = excluded.reconciled_marker,
				pending_marker = excluded.pending_marker
		`);
    const tombstoneStmt = this.db.prepare(
      "UPDATE files SET deleted = 1, indexed_at = ? WHERE normalized_path = ? AND deleted = 0"
    );
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const record of upserts) {
        upsertStmt.run(
          record.normalizedPath,
          record.rootPath,
          record.relativePath,
          record.fileName,
          record.ruleName,
          record.mtimeMs,
          record.size,
          record.parserId,
          record.parserVersion,
          record.maxFileSizeKb,
          record.docId,
          record.indexedAt ?? now,
          record.reconciledMarker ?? null,
          record.pendingMarker ?? null
        );
      }
      for (const path of tombstonePaths) {
        tombstoneStmt.run(now, path);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
};

// src/index.ts
var LOG = "gety_ext_files:";
var UPDATE_BATCH_COUNT = 12;
var UPDATE_BATCH_BYTES = 4 * 1024 * 1024;
function messageOf(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 240 ? `${message.slice(0, 240)}...` : message;
}
function effectiveRuleSignature(rules) {
  return rules.map(
    (r) => `${r.name}|${r.paths.join(",")}|${r.extensions.join(",")}|${r.maxFileSizeKb}|${r.parserId ?? "auto"}`
  ).join(";");
}
var ExtFilesConnector = class extends Connector {
  registry = defaultRegistry();
  onLoad() {
    const options = parseConfig(this.config, {
      registry: this.registry,
      homeDir: this.homeDir
    });
    if (options.rules.length === 0) {
      console.info(
        `${LOG} no scan rules configured; standing by (dataDir=${this.dataDir || "(fallback)"})`
      );
      return;
    }
    console.info(
      `${LOG} loaded ${options.rules.length} rule(s), ${options.rules.reduce((n, r) => n + r.paths.length, 0)} root(s); dataDir=${this.dataDir || "(fallback)"}`
    );
    console.info(`${LOG} rules: ${effectiveRuleSignature(options.rules)}`);
  }
  async *poll() {
    const options = parseConfig(this.config, {
      registry: this.registry,
      homeDir: this.homeDir
    });
    const dbPath = resolveStateDbPath(this.dataDir, this.homeDir);
    const store = new StateStore(dbPath);
    try {
      throwIfAborted(this.signal);
      const previous = parseConnectorState(this.lastState);
      const stateGen = previous?.generation ?? null;
      const dbGen = store.getGeneration();
      const firstRun = stateGen == null && dbGen == null;
      const pendingReconcile = store.isReconcilePending();
      const mismatch = !firstRun && stateGen !== dbGen;
      const reconcile = pendingReconcile || mismatch;
      let reconcileMarker = pendingReconcile ? store.getReconcileMarker() : null;
      if (pendingReconcile && (reconcileMarker == null || stateGen == null)) {
        reconcileMarker = crypto.randomUUID();
        store.beginReconcile(reconcileMarker);
      } else if (pendingReconcile) {
        store.resolveInflightReconcile(
          reconcileMarker,
          stateGen === dbGen
        );
      } else if (reconcile) {
        reconcileMarker = crypto.randomUUID();
        store.beginReconcile(reconcileMarker);
      }
      if (stateGen != null && dbGen != null && stateGen === dbGen) {
        const purged = store.purgeAcknowledgedTombstones();
        if (purged > 0) {
          console.info(`${LOG} purged ${purged} acknowledged tombstone(s)`);
        }
      }
      const discovery = await discoverFiles(options, this.registry, {
        homeDir: this.homeDir,
        signal: this.signal,
        logger: (message) => console.warn(message)
      });
      throwIfAborted(this.signal);
      const rows = store.allRows();
      const rowByPath = new Map(rows.map((row) => [row.normalizedPath, row]));
      const configuredRoots = new Set(discovery.configuredRoots);
      const tombstoneRows = [];
      const tombstonePaths = [];
      if (reconcile) {
        for (const row of rows) {
          if (row.deleted) {
            tombstoneRows.push({
              normalizedPath: row.normalizedPath,
              docId: row.docId
            });
          }
        }
      }
      for (const row of rows) {
        if (row.deleted) continue;
        let remove = false;
        if (!configuredRoots.has(row.rootPath)) {
          remove = true;
        } else if (isPathSuppressed(row.normalizedPath, options)) {
          remove = true;
        } else if (discovery.completeRoots.has(row.rootPath) && !discovery.candidates.has(row.normalizedPath)) {
          remove = true;
        }
        if (remove) {
          tombstoneRows.push({
            normalizedPath: row.normalizedPath,
            docId: row.docId
          });
          tombstonePaths.push(row.normalizedPath);
        }
      }
      const candidatesSorted = [...discovery.candidates.values()].sort(
        (a, b) => a.normalizedPath.localeCompare(b.normalizedPath)
      );
      const changed = [];
      for (const candidate of candidatesSorted) {
        const row = rowByPath.get(candidate.normalizedPath);
        const fieldsUnchanged = row != null && !row.deleted && row.mtimeMs === candidate.mtimeMs && row.size === candidate.size && row.parserId === candidate.parser.id && row.parserVersion === candidate.parser.version && row.maxFileSizeKb === candidate.maxFileSizeKb && row.rootPath === candidate.rootPath && row.ruleName === candidate.ruleName;
        const unchanged = reconcile ? fieldsUnchanged && row?.reconciledMarker === reconcileMarker : fieldsUnchanged;
        if (!unchanged) changed.push(candidate);
      }
      const toProcess = changed.slice(0, options.maxFilesPerPoll);
      const pendingLimitHit = changed.length > toProcess.length;
      if (pendingLimitHit) {
        console.info(
          `${LOG} per-poll budget ${options.maxFilesPerPoll}: processed ${toProcess.length}/${changed.length} changed files; remaining continue next poll`
        );
      }
      console.info(
        `${LOG} scan candidates=${discovery.candidates.size} changed=${changed.length} tombstones=${tombstoneRows.length} reconcile=${reconcile} budget=${options.maxFilesPerPoll}`
      );
      let batch = [];
      let batchBytes = 0;
      let lastProgressAt = Date.now();
      const flushBatch = () => {
        const out = batch;
        batch = [];
        batchBytes = 0;
        return out;
      };
      for (const row of tombstoneRows) {
        batch.push(del(row.docId));
        batchBytes += 256;
        if (batch.length >= UPDATE_BATCH_COUNT || batchBytes >= UPDATE_BATCH_BYTES) {
          yield { updates: flushBatch() };
          throwIfAborted(this.signal);
        }
      }
      const upserts = [];
      let processed = 0;
      let failed = 0;
      for (const candidate of toProcess) {
        throwIfAborted(this.signal);
        try {
          const bounded = await readBoundedFile(candidate, this.signal);
          throwIfAborted(this.signal);
          const meta = parserMetaFor(candidate, bounded, this.signal);
          const parsed = await candidate.parser.parse(bounded.bytes, meta);
          throwIfAborted(this.signal);
          const docId = await docIdForPath(candidate.normalizedPath);
          const doc = buildWireDoc(
            candidate,
            parsed,
            docId,
            bounded.truncated,
            bounded.originalSize
          );
          batch.push(upsert(doc));
          batchBytes += Math.max(
            1024,
            (doc.content?.length ?? 0) * 3 + JSON.stringify(doc.metadata ?? {}).length * 3 + 4096
          );
          upserts.push({
            normalizedPath: candidate.normalizedPath,
            rootPath: candidate.rootPath,
            relativePath: candidate.relativePath,
            fileName: candidate.fileName,
            ruleName: candidate.ruleName,
            mtimeMs: candidate.mtimeMs,
            size: candidate.size,
            parserId: candidate.parser.id,
            parserVersion: candidate.parser.version,
            maxFileSizeKb: candidate.maxFileSizeKb,
            docId,
            reconciledMarker: null,
            pendingMarker: reconcile ? reconcileMarker : null
          });
          processed += 1;
        } catch (error) {
          if (this.signal.aborted) throw error;
          if (error instanceof Error && error.name === "AbortError") {
            throw error;
          }
          failed += 1;
          console.warn(
            `${LOG} skipped ${candidate.normalizedPath}: ${messageOf(error)}`
          );
          continue;
        }
        if (batch.length >= UPDATE_BATCH_COUNT || batchBytes >= UPDATE_BATCH_BYTES) {
          yield { updates: flushBatch() };
          throwIfAborted(this.signal);
        }
        if (Date.now() - lastProgressAt > 5e3) {
          lastProgressAt = Date.now();
          console.info(
            `${LOG} processed ${processed}/${toProcess.length} changed files (${failed} skipped)`
          );
        }
      }
      throwIfAborted(this.signal);
      let newGeneration = dbGen;
      const dbChanged = upserts.length > 0 || tombstonePaths.length > 0;
      if (dbChanged || reconcile || dbGen == null) {
        if (dbChanged) {
          store.applyChanges(upserts, tombstonePaths);
        }
        newGeneration = store.nextGeneration();
      }
      if (reconcile) {
        if (pendingLimitHit || failed > 0) {
          store.setReconcilePending(true);
        } else {
          store.finishReconcile();
        }
      }
      const cursor = {
        lastCompletedAt: (/* @__PURE__ */ new Date()).toISOString(),
        scannedCandidates: discovery.candidates.size,
        processedThisPoll: processed,
        pendingLimitHit,
        reconciliation: reconcile
      };
      const nextState = makeConnectorState(newGeneration, cursor);
      const finalBatch = flushBatch();
      yield { updates: finalBatch, state: nextState };
      if (failed > 0) {
        console.warn(
          `${LOG} poll completed with ${failed} skipped file(s); they will retry next poll`
        );
      }
    } finally {
      store.close();
    }
  }
};
export {
  ExtFilesConnector as default
};
//# sourceMappingURL=main.js.map

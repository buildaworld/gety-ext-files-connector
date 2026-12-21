# gety-ext-files-connector

Gety `0.8.0` 的本地扩展文件类型连接器：把 Gety 原生白名单之外的本地文件（首期内置 `.eml` 与 `.log` / 纯文本配置等）**只读**索引为可搜索文档，并可在 Gety 后续原生支持某些格式时平滑退让、避免重复索引。

- 不修改、不转换、不移动原文件；邮件**不解包**，附件**不落盘**。
- 只通过官方 Deno Connector API 输出 `upsert` / `delete`，不访问 Gety 私有数据库，不修改宿主数据。
- 多路径 + 多后缀 + 排除规则 + 可插拔解析器注册表，新增格式只需加一个 `FileParser` 模块。

## 环境要求

- Gety **0.8.0** 或更高版本（使用 Gety 内置 Deno 2.8.1 实测；本机 Deno 2.9.9 亦可开发测试）。
- 无需任何 API Key 或网络访问。

## 安装

在 Gety 客户端的远程连接器入口粘贴仓库地址：

```text
https://github.com/buildaworld/gety-ext-files-connector
```

首次安装后默认 `rules` 为空，连接器静默待命、不报错也不扫描任何目录；按需填写扫描规则后保存，连接器会按 300 秒间隔增量扫描（字段说明与下方示例中的 `~/Documents/Email`、`~/Logs` 均为通用占位路径，请替换为自己的目录）。

## 配置

Gety 配置字段均为扁平字符串/数字，`rules` 使用 JSON 字符串表达多条规则；`rules` 留空时回落到 `roots` + `extensions` + `exclude_patterns` 简写。**`rules` 与 `roots` 都留空时连接器静默待命（0 报错、不扫描任何路径）**；把已有规则清空为 `[]` 会对旧索引发出删除 tombstone。

### `rules`（推荐）

JSON 数组，每条规则支持：

| 字段 | 说明 |
|---|---|
| `name` | 规则名，写入文档 metadata `rule_name`。 |
| `paths` | 必需，目录路径数组（也接受换行/分号分隔字符串）；支持 `~/` 展开，必须是绝对路径。 |
| `extensions` | 后缀数组，大小写不敏感，可省略前导 `.`，`*` 表示任意后缀；缺省继承顶层 `extensions`（再缺省为内置纯文本列表）。 |
| `exclude_patterns` | 排除模式数组，覆盖顶层列表（仍始终附带内置 `.git/`、`node_modules/`、`@eaDir/`）。`archive/` 排除任意层级的该目录整棵子树；`*.tmp` 匹配任意路径段；含 `/` 的 glob 匹配相对 POSIX 路径。 |
| `max_file_size_kb` | 单文件读取上限（1–8192 KB，默认 2048）。`.eml` 超过上限时只读头部至上限（`head_only`）；其他纯文本只读头部 70% + 尾部 30%（`head_tail`），中间不读入内存，正文与 metadata 标注截断。 |
| `parser` | 可选显式解析器 id（如 `eml_mime`、`plain_text`）；省略或 `auto` 按后缀自动路由，未知后缀回落 `plain_text`；未知显式 id 会明确报错。 |

`rules` 通用示例（默认 `rules` 为 `[]` 不填写任何路径；需要时按此填写，占位路径请替换）：

```json
[
  {
    "name": "Email archive",
    "paths": ["~/Documents/Email"],
    "extensions": [".eml"],
    "exclude_patterns": [".git/", "node_modules/", "@eaDir/"],
    "max_file_size_kb": 2048
  },
  {
    "name": "Text logs",
    "paths": ["~/Logs"],
    "extensions": [".log", ".conf", ".cfg", ".ini", ".yaml", ".yml", ".toml", ".json", ".csv"],
    "exclude_patterns": [".git/", "node_modules/", "@eaDir/"],
    "max_file_size_kb": 2048
  }
]
```

### 顶层字段

| 字段 | 默认 | 说明 |
|---|---|---|
| `rules` | `[]` | 多规则 JSON；默认空数组（不扫描任何路径，静默待命）；留空时使用兼容简写。清空已有规则会对旧文档发出删除 tombstone。 |
| `roots` | `""` | 兼容简写：目录列表，每行/逗号/分号分隔，仅 `rules` 为空时生效；`rules` 与 `roots` 均为空时静默待命。 |
| `extensions` | `.eml,.log,.conf,.cfg,.ini,.yaml,.yml,.toml,.json,.csv` | 兼容简写后缀列表；顶层文本框留空（`""`）时回落到该默认列表。 |
| `exclude_patterns` | `.git/,node_modules/,@eaDir/` | 兼容简写排除模式。 |
| `disabled_extensions` | `[]` | 全局停用后缀（JSON 数组或逗号分隔，`*` 表示全部）。优先于规则；已有文档下一轮发出 `delete` tombstone 并停止索引。 |
| `skip_gety_native_extensions` | `true` | 自动跳过 Gety `0.8.0` 已原生支持的 17 种后缀，避免与原生 `folder` 源重复索引。 |
| `max_file_size_kb` | `2048` | 默认单文件读取上限（1–8192 KB）。 |
| `max_files_per_poll` | `2000` | 每轮最多解析/重索引的变更文件数（1–100000），剩余留到下一轮；删除 tombstone 不受此限制。 |

## 与 Gety 原生格式共存（平滑退让）

Gety `0.8.0` 原生支持的后缀：

```text
.txt .md .html .htm .pdf .doc .docx .xls .xlsx .ppt .pptx
.jpg .jpeg .png .gif .bmp .tif
```

- **默认防重**：`skip_gety_native_extensions` 默认开启，即使误把 `.pdf` / `.txt` 等写进规则（或规则使用 `*`）也会自动跳过，不会与 Gety 原生 `folder` 源形成双份索引。确需由本连接器处理这些后缀时，把它设为 `false`。
- **未来 Gety 新增原生格式时一键退让**：当 Gety 后续版本原生支持 `.eml` 或 `.log` 等格式，只需把这些后缀加入 `disabled_extensions`（或直接从规则 `extensions` 中删去）。下一轮同步会：
  1. 停止索引这些后缀的新文件；
  2. 对已索引的对应文档发出 `delete` tombstone，清空旧索引，把该格式交还 Gety 原生引擎；
  3. 继续索引规则中其余非原生后缀，无需卸载连接器。
- 之后再把这些后缀从 `disabled_extensions` 移除即可恢复由本连接器索引（仅限重新解析并 upsert 对应文件）。
- 若某次配置错误地停用了全部后缀，可用 `disabled_extensions: ["*"]` 明确停用整个连接器而保留其他配置。

## 可插拔解析器（Parser Registry）

`src/parsers/mod.ts` 定义统一接口：

```ts
export interface FileParser {
  readonly id: string;
  readonly version: number;
  readonly extensions: readonly string[];
  /** 超大文件截断方式；默认 head_tail，.eml 使用 head_only */
  readonly truncateMode?: 'head_tail' | 'head_only';
  parse(
    source: Uint8Array | ReadableStream<Uint8Array>,
    meta: ParserMeta,
  ): ParsedFile | Promise<ParsedFile>;
}
```

新增格式只需两步，扫描、增量状态、tombstone、批次同步主干均无需修改：

1. 在 `src/parsers/` 下新增模块并实现 `FileParser`，返回 `{ title, content, contentFormat?, metadata, updatedAt }`；
2. 在 `src/parsers/index.ts` 的 `defaultRegistry()` 中 `registry.register(yourParser)`，并在规则中用 `parser` 显式指定 `id`（或按 `extensions` 自动路由）。

修改 `parser.version` 后，只有使用该解析器的文件会在下一轮重索引。

### 内置解析器

- **`plain_text`（version 1）**：覆盖 `.log`、`.conf`、`.cfg`、`.ini`、`.yaml`、`.yml`、`.toml`、`.json`、`.csv` 及任意未注册后缀（自动回落）。UTF-8 / GB18030（含 GBK / GB2312）/ UTF-16 BOM 容错解码，清理控制字符；超大文件采用 `head_tail`（头 70% + 尾 30%）。
- **`eml_mime`（version 2）**：纯内存 RFC 822 / MIME 解析 `.eml`，零落盘解包。支持 RFC 2047 编码头（中文 Subject/From/To/Cc/Date/Message-ID）、递归 multipart、Base64 / Quoted-Printable、UTF-8 / GBK / GB2312 / ISO-8859-1；`text/plain` 优先，仅无纯文本时用清洗后的 `text/html`；输出结构化 Markdown 与附件清单（文件名、MIME、估算解码大小，支持 RFC 2047 与 RFC 2231 文件名）。`text/html` 或伪装成 `text/plain` 的 HTML 都会剥离脚本/样式/标签与内联 `data:*;base64,...` Data URI，并在输出前折叠残留的超长 Base64，附件原始字节不会进入正文或 metadata。超大 `.eml` 使用 `head_only` 仅读头部，避免截断边界把尾部二进制附件拼接到正文。

## 增量、删除与状态

- 本地 SQLite 状态保存在 `this.dataDir/state.sqlite`（`node:sqlite` WAL）；`this.dataDir` 缺失时按 `homeDir`（为空则回退 `HOME`/`USERPROFILE`）重建 Gety 4 级 `connectors/deno/gety-ext-files-connector/data` 路径。
- 增量键包含 `normalized_path`、`mtime_ms`、`size`、`parser_id`、`parser_version`、单文件上限、根路径与规则名；`doc_id = "extfile:" + sha256(normalized_path)`，改名/移动表现为旧路径 delete + 新路径 upsert。
- 仅当根目录完整遍历成功时才把消失文件记为删除 tombstone；根目录缺失、不可读或遍历中断（例如外置盘未挂载）不会误删该根下已索引文档（显式 `disabled_extensions` 或新启用 `skip_gety_native_extensions` 而应退让的后缀除外，它们会按配置直接清理）。Gety 确认 state 后才清理已确认 tombstone。
- 单轮超出 `max_files_per_poll` 的变更留到下一轮按增量游标继续；`parser_version` 升级只重算对应 parser 的文件。
- 当 Gety 的同步 state 丢失或与本地 generation 不一致时自动进入 reconcile 全量重发，并用已确认/在途标记保证跨轮预算或 Gety 未持久化上一轮 state 时不漏发；若 state 被清空则重新开始完整 reconcile。
- 所有扫描、读取与解析路径都会透传 `this.signal`；最终提交前被取消时本地状态不推进，重试安全。

## 安全边界与权限

- 文件读取严格限定在 `rules` 配置的根目录：`Deno.open(..., { read: true })` 只读、跳过 symlink、路径规范化后校验未越出根目录；仅写入本连接器自己的 `state.sqlite`。
- 不访问网络、不执行子进程/命令、不读写 Gety 私有数据库、不写原文件、不将附件解包到磁盘。
- `manifest.json` 使用 `"permissions": "unrestricted"`：Gety 0.8 的 sandbox 权限 schema 只能声明静态 `read` 目录/配置字段，无法覆盖 `rules` JSON 中动态配置任意多个根目录的用法；连接器代码层通过上述根目录约束限制读取范围。

## 开发与测试

```sh
deno task generate   # 从 manifest.json 生成 src/gen/manifest.d.ts
deno task check      # 类型检查
deno task test       # 离线单元测试
deno task lint
deno fmt --check
deno task build      # esbuild 打包 dist/main.js + sourcemap
deno task package    # 生成 release/manifest.json 与 release/<id>-<version>.zip
```

Gety 内置 Deno 兼容性：

```sh
/Applications/Gety.app/Contents/MacOS/deno task check
/Applications/Gety.app/Contents/MacOS/deno task test
```

### 目录结构

| 路径 | 说明 |
|---|---|
| `manifest.json` | Gety 清单、配置字段与额外索引字段。 |
| `src/index.ts` | Connector `onLoad` / `poll`：增量扫描、reconcile、分批 yield、state 提交。 |
| `src/config.ts` | `rules` / 兼容字段 / `disabled_extensions` / `skip_gety_native_extensions` 解析与扩展抑制。 |
| `src/paths.ts` | `homeDir`/`dataDir` 回退、`~` 展开、排除模式与路径越界检查。 |
| `src/scanner.ts` | 只读发现、symlink 跳过、根目录安全 tombstone、有界读取、WireDoc 构造。 |
| `src/state.ts` | SQLite 状态、tombstone、generation、reconcile 标记与前向迁移。 |
| `src/text.ts` | 字符集解码、文本/HTML 清洗、Data URI 与长 Base64 剥离。 |
| `src/parsers/` | `FileParser` 契约、`ParserRegistry` 与内置 `plain_text` / `eml_mime`。 |
| `scripts/` | 构建、打包与 manifest 配置类型生成。 |
| `tests/` | 配置、状态、解析器、截断与端到端 connector 离线单测。 |

## 已知边界

- `.eml` 附件只记录名称、MIME 与估算大小，不提取附件正文（Gety 0.8.0 Connector API 仅接收纯文本文档，且保持“不解包”）。
- 不直接读取 `.mbox` / `.zip` 容器；请先由上游导出为 `.eml` 文件再由本连接器递归索引。
- HTML 清洗以可读正文为目标（容错正则），不是完整 DOM 引擎。
- 超大 `.eml` 仅解析头部上限摘录；其他纯文本为头 70% + 尾 30% 摘录，正文可能不完整并在正文与 metadata 显式标注。

## 许可

[MIT](./LICENSE) © 2026 buildaworld

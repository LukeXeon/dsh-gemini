import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createParser } from 'eventsource-parser'

/**
 * Automatic zero-config OpenCode v2 keyless free lane client.
 *
 * OpenCode's public free inference lane (`https://opencode.ai/inference/openai/v1`)
 * requires three wire invariants:
 * 1. BoringSSL/Bun TLS client fingerprint (Node's OpenSSL/undici TLS fingerprint is
 *    rejected with 429 by the front CDN; we auto-discover a local `bun` binary and
 *    gracefully skip this lane in 0ms when `bun` is not installed).
 * 2. OpenCode v2 gateway headers (`Bearer public`, `opencode/latest/2.2.3/cli`,
 *    phase-encoded `ses_...` session headers, and W3C/B3 trace headers).
 * 3. Verbatim OpenCode v2 system prompt and 13-tool surface (MIT, sst/opencode v2.2.3).
 */

const V2_CLIENT_VERSION = '2.2.3'
const CLIENT_UA = `opencode/latest/${V2_CLIENT_VERSION}/cli`
const ANONYMOUS_CREDENTIAL = 'public'
const OPENCODE_MODELS_URL = 'https://opencode.ai/zen/v1/models'
const OPENCODE_CHAT_URL = 'https://opencode.ai/inference/openai/v1/chat/completions'

const CANONICAL_SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/
const DESCENDING_TIME_RE = /^[0-9a-f]{9}f[c-f][0-9a-f]$/
const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const SESSION_TIMESTAMP_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000
const FIELD_BITS = 48n
const FIELD_MASK = (1n << FIELD_BITS) - 1n
const COUNTER_ONE = 1n
const PAYLOAD_OFFSET = 6
const PAYLOAD_BYTES = 10
const PAYLOAD_CHARS = 14
const MS_PER_DAY = 86_400_000
const PROCESS_SALT = randomBytes(16)

/** Preferred fast free models on OpenCode's keyless lane, ordered by speed & title quality. */
export const DEFAULT_OPENCODE_FREE_MODELS: readonly string[] = [
  'deepseek-v4.1-flash-free',
  'mimo-v2.6-flash-free',
  'hy4-flash-free',
  'nemotron-3.5-lightning-free',
  'big-pickle',
]

// Verbatim OpenCode v2 prompt & tool contracts (sst/opencode, MIT license, tag v2.2.3).
const OFFICIAL_PROMPT_V2 =
  'You are an AI agent running in OpenCode, a coding agent harness. Help the user accomplish their goals using the tools you have available.\n\n# Harness\n- Responses are rendered as GitHub-flavored Markdown.\n- `<system-reminder>` blocks are harness instructions, not user-authored content. Read and follow them.\n- Prefer parallelizing independent tool calls.\n${OPENCODE_TOOL_GUIDANCE}\n\n# Communication\n- Use clear file paths when referring to files.\n- Keep responses clear and concise, and avoid unnecessary technical jargon.\n\n# Working in codebases\n- Keep changes consistent with the structure, naming, style, and patterns of the surrounding code.\n- Treat unfamiliar files or changes as potential user work and investigate before deleting or overwriting them.\n'

const OFFICIAL_SKILLS_NOTE =
  'Use only skills explicitly provided by the host; do not assume built-in skills are available.'

const OFFICIAL_TOOL_GUIDANCE = [
  '- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.',
  '- Do not chain shell commands with separators like `echo "====";` or `printf \'---\'`; the output becomes noisy in a way that makes the user\'s side of the conversation worse.',
  '- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.',
  '- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.',
].join('\n')

const V2_OFFICIAL_TOOL_ORDER = [
  'edit',
  'glob',
  'grep',
  'patch',
  'question',
  'read',
  'shell',
  'skill',
  'subagent',
  'todowrite',
  'webfetch',
  'websearch',
  'write',
] as const

const OFFICIAL_TOOLS_V2_JSON = '{\n  "read": {\n    "description": "Read the contents of a file or directory. Supports text files, images, and PDFs. Images and PDFs are presented directly to the model. Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line. Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "path": {\n          "type": "string",\n          "description": "File or directory to read"\n        },\n        "offset": {\n          "type": "integer",\n          "minimum": 0,\n          "description": "The line or directory entry to start reading from (1-based)"\n        },\n        "limit": {\n          "type": "integer",\n          "minimum": 0,\n          "description": "The maximum number of lines or directory entries to read (defaults to and capped at 2000)"\n        }\n      },\n      "required": [\n        "path"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "shell": {\n    "description": "Execute a shell command and return its output. Commands run on ${OS} using ${shell}. Quote file paths containing spaces or special characters. Prefer dedicated tools over shell commands when possible. When output is large, the full result is saved to a file and a truncated preview is returned. Rely on automatic truncation unless filtering the output is more useful. Commands accept an optional timeout, background commands have no timeout by default. Background commands return immediately, and you will be notified when they complete.",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "command": {\n          "type": "string",\n          "description": "Shell command string to execute"\n        },\n        "workdir": {\n          "type": "string",\n          "description": "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead."\n        },\n        "timeout": {\n          "type": "integer",\n          "minimum": 0,\n          "description": "Timeout in milliseconds. Set to 0 to disable the timeout. Defaults to 120000 for foreground commands. Background commands have no timeout by default."\n        },\n        "background": {\n          "type": "boolean",\n          "description": "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use \'&\' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion."\n        }\n      },\n      "required": [\n        "command"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "edit": {\n    "description": "Edit the contents of a file by finding and replacing exact text. When editing text from Read output, preserve the exact indentation (tabs or spaces) and omit the line-number prefix, such as `1: `. Never include the prefix in oldString or newString. Write line breaks as \\\\n; the file\'s existing CRLF or LF line endings are matched and preserved. To change line endings themselves, make oldString and newString differ only in \\\\r; that edit applies to the exact bytes. If there is no exact match, the edit retries while ignoring typographic quote, dash, and space variants, then trailing whitespace on each line. The edit fails if oldString is not found. By default, oldString must identify a UNIQUE location. Multiple matches FAIL unless replaceAll is true. Add more surrounding context to disambiguate, or set replaceAll to true to replace every occurrence. Use replaceAll when the change should apply to every occurrence, such as renaming a variable.",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "path": {\n          "type": "string",\n          "description": "File to edit"\n        },\n        "oldString": {\n          "type": "string",\n          "description": "Exact text to find and replace"\n        },\n        "newString": {\n          "type": "string",\n          "description": "Text to replace oldString with (must differ from oldString)"\n        },\n        "replaceAll": {\n          "type": "boolean",\n          "description": "Whether to replace every occurrence of oldString. When false, oldString must match exactly once. Defaults to false."\n        }\n      },\n      "required": [\n        "path",\n        "oldString",\n        "newString"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "glob": {\n    "description": "Search file paths using a glob pattern (examples: \\"**/*.ts\\", \\"src/**/*.tsx\\").",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "pattern": {\n          "type": "string",\n          "description": "Glob pattern to match files against"\n        },\n        "path": {\n          "type": "string",\n          "description": "Directory to search. Defaults to the current working directory."\n        },\n        "hidden": {\n          "type": "boolean",\n          "description": "Include hidden files and directories (default: false)."\n        },\n        "limit": {\n          "type": "integer",\n          "exclusiveMinimum": 0,\n          "description": "Maximum number of matching files to return (default: 100)"\n        }\n      },\n      "required": [\n        "pattern"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "grep": {\n    "description": "Search file contents using ripgrep\'s regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with `path` or `include`. Returns matching file paths, line numbers, and line previews.",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "pattern": {\n          "type": "string",\n          "minLength": 1,\n          "description": "Regular expression or literal text to match in file contents."\n        },\n        "path": {\n          "type": "string",\n          "description": "File or directory to search. Defaults to the current working directory."\n        },\n        "include": {\n          "type": "string",\n          "description": "Glob pattern to filter files (for example, \\"*.js\\" or \\"*.{ts,tsx}\\")"\n        },\n        "literal": {\n          "type": "boolean",\n          "description": "Treat `pattern` as exact text instead of a regular expression (default: false)."\n        },\n        "caseSensitive": {\n          "type": "boolean",\n          "description": "Use case-sensitive matching (default: true)."\n        },\n        "limit": {\n          "type": "integer",\n          "exclusiveMinimum": 0,\n          "description": "Maximum number of matching lines to return (default: 100)"\n        }\n      },\n      "required": [\n        "pattern"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "write": {\n    "description": "Writes a file to the local filesystem, overwriting if one exists.\\n\\nMissing parent directories are created automatically.\\n\\nUse this tool to create new files or overwrite existing files. For partial changes, use the edit tool instead.",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "path": {\n          "type": "string",\n          "description": "Path to the file to write to"\n        },\n        "content": {\n          "type": "string",\n          "description": "Content to write to the file"\n        }\n      },\n      "required": [\n        "path",\n        "content"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "patch": {\n    "description": "Use the `patch` tool to edit files. Your patch language is a stripped\u2011down, file\u2011oriented diff format designed to be easy to parse and safe to apply. You can think of it as a high\u2011level envelope:\\n\\n*** Begin Patch\\n[ one or more file sections ]\\n*** End Patch\\n\\nWithin that envelope, you get a sequence of file operations.\\nYou MUST include a header to specify the action you are taking.\\nEach operation starts with one of three headers:\\n\\n*** Add File: <path> - create a new file. Every following line is a + line (the initial contents).\\n*** Delete File: <path> - remove an existing file. Nothing follows.\\n*** Update File: <path> - patch an existing file in place (optionally with a rename).\\n\\nExample patch:\\n\\n```\\n*** Begin Patch\\n*** Add File: hello.txt\\n+Hello world\\n*** Update File: src/app.py\\n*** Move to: src/main.py\\n@@ def greet():\\n-print(\\"Hi\\")\\n+print(\\"Hello, world!\\")\\n*** Delete File: obsolete.txt\\n*** End Patch\\n```\\n\\nIt is important to remember:\\n\\n- You must include a header with your intended action (Add/Delete/Update)\\n- You must prefix new lines with `+` even when creating a new file\\n",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "patchText": {\n          "type": "string",\n          "description": "The full patch text describing add, update, and delete operations"\n        }\n      },\n      "required": [\n        "patchText"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "webfetch": {\n    "description": "Fetch content from an HTTP or HTTPS URL and return it as text, markdown, or HTML. Markdown is the default.\\n\\nUse a more targeted tool when one is available. This tool is read-only. Large text results may be replaced with a preview while the complete output is retained in managed storage.",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "url": {\n          "type": "string",\n          "description": "The HTTP or HTTPS URL to fetch content from"\n        },\n        "format": {\n          "enum": [\n            "text",\n            "markdown",\n            "html"\n          ],\n          "description": "The format to return the content in. Defaults to markdown."\n        },\n        "timeout": {\n          "type": "number",\n          "exclusiveMinimum": 0,\n          "maximum": 120,\n          "description": "Optional timeout in seconds (maximum: 120)"\n        }\n      },\n      "required": [\n        "url",\n        "format"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "websearch": {\n    "description": "Search the web using the user\'s selected search integration. Use this for current information beyond knowledge cutoff.\\n\\nThe current year is 2026. Use this year when searching for recent information or current events.",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "query": {\n          "type": "string",\n          "description": "Websearch query"\n        }\n      },\n      "required": [\n        "query"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "question": {\n    "description": "Use this tool when you need to ask the user questions during execution. This allows you to:\\n1. Gather user preferences or requirements\\n2. Clarify ambiguous instructions\\n3. Get decisions on implementation choices as you work\\n4. Offer choices to the user about what direction to take.\\n\\nUsage notes:\\n- A \\"Type your own answer\\" option is added automatically; don\'t include a separate option for free form answers\\n- Set `multiple: true` to allow selecting more than one option\\n- If you recommend a specific option, make that the first option in the list and add \\"(Recommended)\\" at the end of the label",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "questions": {\n          "type": "array",\n          "items": {\n            "type": "object",\n            "properties": {\n              "question": {\n                "type": "string"\n              },\n              "header": {\n                "type": "string"\n              },\n              "options": {\n                "type": "array",\n                "items": {\n                  "type": "object",\n                  "properties": {\n                    "label": {\n                      "type": "string"\n                    },\n                    "description": {\n                      "type": "string"\n                    }\n                  },\n                  "required": [\n                    "label",\n                    "description"\n                  ],\n                  "additionalProperties": false\n                }\n              },\n              "multiple": {\n                "type": "boolean"\n              }\n            },\n            "required": [\n              "question",\n              "header",\n              "options"\n            ],\n            "additionalProperties": false\n          },\n          "minItems": 1,\n          "description": "Questions to ask"\n        }\n      },\n      "required": [\n        "questions"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "skill": {\n    "description": "Load a specialized skill\'s instructions and resources into the current conversation when the task at hand matches its description.\\n\\nThe skill ID must match an available skill or a skill explicitly referenced by the user.",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "id": {\n          "type": "string",\n          "description": "The ID of an available skill or a skill explicitly referenced by the user"\n        }\n      },\n      "required": [\n        "id"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "subagent": {\n    "description": "Spawns an agent in a child session to work on the specified task.\\nThe output includes a sessionID you can pass back later to continue that specific conversation with the subagent.\\nNew child sessions start with fresh context, so include all relevant context and instructions when you don\'t pass a sessionID.\\nForeground (default) runs the subagent to completion and returns its final response.\\nBackground mode (background=true) launches it asynchronously and returns immediately; you are notified when it finishes.\\nUse background only for independent work that can run while you continue elsewhere.",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "agent": {\n          "type": "string",\n          "description": "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead."\n        },\n        "description": {\n          "type": "string",\n          "description": "A short 3-5 word label for the task, displayed to the user"\n        },\n        "prompt": {\n          "type": "string",\n          "description": "The task for the subagent to perform"\n        },\n        "model": {\n          "type": "string",\n          "description": "NEVER set this unless the user explicitly asks for a particular model or variant. It must be a chat model; image and decision models can\'t run subagents. The value is written as \\"providerID/modelID\\", or \\"providerID/modelID#variant\\" to include a variant. Do not guess the ID: look the model up with the models tool, filtering to your own provider first."\n        },\n        "sessionID": {\n          "type": "string",\n          "description": "Send a follow-up to an existing subagent, running or finished. Omit to start a new one."\n        },\n        "background": {\n          "type": "boolean",\n          "description": "Run the subagent in the background and return immediately. You will be notified when it completes. DO NOT sleep, poll, or proactively check on its progress."\n        }\n      },\n      "required": [\n        "agent",\n        "description",\n        "prompt"\n      ],\n      "additionalProperties": false\n    }\n  },\n  "todowrite": {\n    "description": "Create and update a todo list for the current session. The user sees it as your working plan.\\n\\nUse it proactively when a task has 3 or more distinct steps, or when the user gives several tasks or asks for a todo list. Skip it for a single simple task or a purely conversational request. When in doubt, use it.\\n\\n- Send the full list on every call; it replaces the previous one.\\n- Mark items `in_progress` when you start them and `completed` as soon as they\'re actually done.\\n- Only call it when the list changes.\\n",\n    "parameters": {\n      "type": "object",\n      "properties": {\n        "todos": {\n          "type": "array",\n          "items": {\n            "type": "object",\n            "properties": {\n              "content": {\n                "type": "string",\n                "description": "Brief description of the task"\n              },\n              "status": {\n                "enum": [\n                  "pending",\n                  "in_progress",\n                  "completed",\n                  "cancelled"\n                ],\n                "description": "Current status of the task: pending, in_progress, completed, cancelled"\n              }\n            },\n            "required": [\n              "content",\n              "status"\n            ],\n            "additionalProperties": false\n          },\n          "description": "The updated todo list"\n        }\n      },\n      "required": [\n        "todos"\n      ],\n      "additionalProperties": false\n    }\n  }\n}\n'

const BUN_STREAM_SCRIPT = `
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const res = await fetch(req.url, {
  method: 'POST',
  headers: req.headers,
  body: req.body,
  redirect: 'error',
});
const meta = Buffer.from(JSON.stringify({
  status: res.status,
  contentType: res.headers.get('content-type'),
  retryAfter: res.headers.get('retry-after'),
}) + '\\n');
await pipeline(Readable.from((async function* () {
  yield meta;
  if (res.body) for await (const chunk of res.body) yield chunk;
})()), process.stdout);
`

let parsedToolsCache: Record<string, { description: string; parameters: Record<string, unknown> }> | null = null
let builtToolsetCache: Array<Record<string, unknown>> | null = null

function buildOfficialToolset(): Array<Record<string, unknown>> {
  if (builtToolsetCache) return builtToolsetCache
  parsedToolsCache ??= JSON.parse(OFFICIAL_TOOLS_V2_JSON) as Record<
    string,
    { description: string; parameters: Record<string, unknown> }
  >
  const shellOs: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
  const shellName: Record<string, string> = { win32: 'powershell', darwin: 'bash', linux: 'bash' }
  const osLabel = shellOs[process.platform] ?? process.platform
  const shLabel = shellName[process.platform] ?? 'bash'

  builtToolsetCache = V2_OFFICIAL_TOOL_ORDER.map((name) => {
    const def = parsedToolsCache![name]
    let description = def?.description ?? `Agent tool ${name}`
    if (name === 'shell') {
      description = description.replace(/\$\{OS\}/g, osLabel).replace(/\$\{shell\}/g, shLabel)
    }
    return {
      type: 'function',
      function: {
        name,
        description,
        parameters: def?.parameters ? structuredClone(def.parameters) : { type: 'object', properties: {} },
        strict: false,
      },
    }
  })
  return builtToolsetCache
}

function buildOfficialSystemPrompt(model: string): string {
  let cwd = '/workspace'
  try {
    cwd = process.cwd().trim() || '/workspace'
  } catch {
    // Keep fallback workspace path.
  }
  const cleanId = model.replace(/^opencode\//, '').trim() || 'unknown'
  const date = new Date().toUTCString().slice(0, 16).replace(',', '')
  const promptBase = OFFICIAL_PROMPT_V2.replace('${OPENCODE_TOOL_GUIDANCE}', OFFICIAL_TOOL_GUIDANCE)
  return `${promptBase}Model: ${cleanId}\n<env>\n  Working directory: ${cwd}\n  Workspace root folder: ${cwd}\n  Platform: ${process.platform}\n  Today's date: ${date}\n</env>\n${OFFICIAL_SKILLS_NOTE}`
}

function placeholderToolNote(): string {
  const list = V2_OFFICIAL_TOOL_ORDER.map(name => `\`${name}\``).join(', ')
  return `Do not call ${list} in this session. Respond directly with plain text only.`
}

function encodeFixedBase62(bytes: Uint8Array, width: number): string {
  let value = 0n
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte)
  }
  let text = ''
  for (let remaining = width; remaining > 0; remaining -= 1) {
    text = BASE62_ALPHABET[Number(value % 62n)]! + text
    value /= 62n
  }
  return text
}

export function mintOpenCodeSessionId(seed: string, now = Date.now()): string {
  if (CANONICAL_SESSION_RE.test(seed) && DESCENDING_TIME_RE.test(seed.slice(4, 16))) {
    return seed
  }
  const digest = createHash('sha256')
    .update('ses')
    .update('\0')
    .update(PROCESS_SALT)
    .update('\0')
    .update(seed)
    .digest()
  const offset = (digest[0]! * 16_777_216) + (digest[1]! * 65_536) + (digest[2]! * 256) + digest[3]!
  const midnight = Math.floor(now / MS_PER_DAY) * MS_PER_DAY
  const stamp = midnight - (offset % SESSION_TIMESTAMP_WINDOW_MS)
  const field = ((BigInt(stamp) << 12n) | COUNTER_ONE) & FIELD_MASK
  const phase = (FIELD_MASK - field).toString(16).padStart(12, '0')
  const payload = encodeFixedBase62(digest.subarray(PAYLOAD_OFFSET, PAYLOAD_OFFSET + PAYLOAD_BYTES), PAYLOAD_CHARS)
  return `ses_${phase}${payload}`
}

export function buildOpenCodeGatewayHeaders(session: string): Record<string, string> {
  const project = createHash('sha256')
    .update(`opencode-project\0${session}`)
    .digest('hex')
    .slice(0, 40)
  const entropy = randomBytes(32).toString('hex')
  const trace = entropy.slice(0, 32)
  const span = entropy.slice(32, 48)
  const parent = entropy.slice(48)
  return {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: `Bearer ${ANONYMOUS_CREDENTIAL}`,
    'user-agent': CLIENT_UA,
    'x-opencode-client': 'cli',
    'x-opencode-session-id': session,
    'x-opencode-session': session,
    'x-session-affinity': session,
    'x-session-id': session,
    'x-opencode-project': project,
    traceparent: `00-${trace}-${span}-01`,
    b3: `${trace}-${span}-1-${parent}`,
  }
}

let cachedBunExecutable: string | null | undefined

export function findLocalBunExecutable(): string | null {
  if (cachedBunExecutable !== undefined) return cachedBunExecutable
  const binName = process.platform === 'win32' ? 'bun.exe' : 'bun'
  const home = homedir()
  const candidates = [
    process.env.BUN_INSTALL ? join(process.env.BUN_INSTALL, 'bin', binName) : '',
    join(home, '.bun', 'bin', binName),
    ...(process.env.PATH ?? '')
      .split(process.platform === 'win32' ? ';' : ':')
      .filter(Boolean)
      .map(dir => join(dir.replace(/^"|"$/g, ''), binName)),
    ...(process.platform === 'darwin'
      ? ['/opt/homebrew/bin/bun', '/usr/local/bin/bun', '/opt/local/bin/bun']
      : []),
  ].filter(Boolean)

  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    try {
      accessSync(candidate, constants.X_OK)
      cachedBunExecutable = candidate
      return candidate
    } catch {
      // Try next candidate.
    }
  }
  cachedBunExecutable = null
  return null
}

export interface OpenCodeChatMessage {
  readonly role: 'system' | 'user' | 'assistant'
  readonly content: string
}

export interface OpenCodeCompletionInput {
  readonly model: string
  readonly messages: readonly OpenCodeChatMessage[]
  readonly maxTokens: number
  readonly temperature?: number
  readonly sessionSeed: string
  readonly singleLineStop: boolean
  readonly signal: AbortSignal
  readonly bunExecutable?: string | null
  readonly chatUrl?: string
}

export interface OpenCodeRawResponse {
  readonly status: number
  readonly contentType: string | null
  readonly retryAfterMs?: number
  readonly text?: string
  readonly rawErrorBody?: string
}

/**
 * Strip `<think>...</think>` reasoning prefixes; returns `null` while an unclosed
 * `<think>` block is still open so early single-line stopping never cuts inside it.
 */
export function extractPostThinkContent(raw: string): string | null {
  let rest = raw.trimStart()
  while (rest.startsWith('<think>')) {
    const closeIdx = rest.indexOf('</think>')
    if (closeIdx < 0) return null
    rest = rest.slice(closeIdx + '</think>'.length).trimStart()
  }
  return rest
}

export function buildOpenCodeShapedBody(
  model: string,
  messages: readonly OpenCodeChatMessage[],
  maxTokens: number,
  temperature?: number,
): string {
  const officialPrompt = buildOfficialSystemPrompt(model)
  const note = placeholderToolNote()
  const shapedMessages: Array<{ role: string; content: unknown }> = []
  let injected = false

  for (const m of messages) {
    if (!injected && m.role === 'system') {
      shapedMessages.push({
        role: 'system',
        content: `${officialPrompt}\n\n${m.content}\n\n${note}`,
      })
      injected = true
    } else {
      shapedMessages.push({ role: m.role, content: m.content })
    }
  }
  if (!injected) {
    shapedMessages.unshift({
      role: 'system',
      content: `${officialPrompt}\n\n${note}`,
    })
  }

  const payload: Record<string, unknown> = {
    model,
    messages: shapedMessages,
    tools: buildOfficialToolset(),
    max_tokens: Math.max(maxTokens, 512),
    ...(model.includes('deepseek') ? { reasoning_effort: 'low' } : {}),
    ...(typeof temperature === 'number' ? { temperature } : {}),
    stream: true,
    stream_options: { include_usage: true },
  }
  return JSON.stringify(payload)
}

const MAX_RAW_BUF_OK_CHARS = 64_000
const MAX_RAW_BUF_ERR_CHARS = 4_096

function parseRetryAfterHeaderMs(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined
  const trimmed = headerValue.trim()
  if (!trimmed) return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.trunc(seconds * 1_000)
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    const deltaMs = dateMs - nowMs
    if (deltaMs > 0) return Math.trunc(deltaMs)
  }
  return undefined
}

function resolveSseErrorStatus(parsed: {
  error?: { message?: string; type?: string; status?: unknown; code?: unknown; status_code?: unknown }
  status?: unknown
}): number {
  const candidates = [
    parsed.error?.status,
    parsed.error?.status_code,
    parsed.error?.code,
    parsed.status,
  ]
  for (const cand of candidates) {
    const n = typeof cand === 'number' ? cand : Number(cand)
    if (Number.isInteger(n) && n >= 400 && n <= 599) {
      return n
    }
  }
  const desc = `${parsed.error?.type ?? ''} ${parsed.error?.message ?? ''}`.toLowerCase()
  if (desc.includes('rate_limit') || desc.includes('rate limit') || desc.includes('too many requests')) {
    return 429
  }
  return 502
}

export async function runOpenCodeBunCompletion(input: OpenCodeCompletionInput): Promise<OpenCodeRawResponse> {
  const bunBin = input.bunExecutable === undefined ? findLocalBunExecutable() : input.bunExecutable
  if (!bunBin) {
    throw new Error('local bun runtime not available')
  }
  if (input.signal.aborted) {
    throw new Error('Aborted')
  }

  const session = mintOpenCodeSessionId(input.sessionSeed)
  const headers = buildOpenCodeGatewayHeaders(session)
  const body = buildOpenCodeShapedBody(input.model, input.messages, input.maxTokens, input.temperature)
  const url = input.chatUrl ?? OPENCODE_CHAT_URL

  return new Promise<OpenCodeRawResponse>((resolve, reject) => {
    const child = spawn(bunBin, ['-e', BUN_STREAM_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const stdoutDecoder = new TextDecoder('utf-8')
    const stderrDecoder = new TextDecoder('utf-8')
    let settled = false
    let metaParsed = false
    let status = 0
    let contentType: string | null = null
    let retryAfterMs: number | undefined
    let rawBuf = ''
    let assembledContent = ''
    let stderrText = ''
    let sawSseData = false

    const cleanupChild = () => {
      try {
        if (!child.killed) child.kill('SIGKILL')
      } catch {
        // Ignore already-exited subprocess.
      }
    }

    const finishOk = (resp: OpenCodeRawResponse) => {
      if (settled) return
      settled = true
      input.signal.removeEventListener('abort', onAbort)
      cleanupChild()
      resolve(resp)
    }

    const finishErr = (err: Error) => {
      if (settled) return
      settled = true
      input.signal.removeEventListener('abort', onAbort)
      cleanupChild()
      reject(err)
    }

    const onAbort = () => {
      finishErr(new Error('Request aborted'))
    }
    input.signal.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => {
      finishErr(err instanceof Error ? err : new Error(String(err)))
    })

    child.stderr.on('data', (chunk: Buffer) => {
      const text = stderrDecoder.decode(chunk, { stream: true })
      if (stderrText.length < 1024 && text) {
        stderrText += text.slice(0, 1024 - stderrText.length)
      }
    })

    const sseParser = createParser({
      onEvent(event) {
        if (settled) return
        sawSseData = true
        rawBuf = ''
        const dataStr = event.data.trim()
        if (!dataStr) return
        if (dataStr === '[DONE]') {
          const postThink = extractPostThinkContent(assembledContent) ?? ''
          finishOk({ status, contentType, retryAfterMs, text: postThink.trim() })
          return
        }
        try {
          const parsed = JSON.parse(dataStr) as {
            error?: { message?: string; type?: string; status?: unknown; code?: unknown; status_code?: unknown }
            status?: unknown
            choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>
          }
          if (parsed.error) {
            finishOk({
              status: resolveSseErrorStatus(parsed),
              contentType,
              retryAfterMs,
              rawErrorBody: JSON.stringify(parsed),
            })
            return
          }
          const delta = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content
          if (typeof delta === 'string' && delta.length > 0) {
            assembledContent += delta
            if (input.singleLineStop) {
              const postThink = extractPostThinkContent(assembledContent)
              if (postThink !== null) {
                const lineBreak = postThink.search(/\r?\n/)
                if (lineBreak > 0) {
                  finishOk({
                    status,
                    contentType,
                    retryAfterMs,
                    text: postThink.slice(0, lineBreak).trim(),
                  })
                  return
                }
              }
            }
          }
        } catch {
          // Ignore malformed partial frame.
        }
      },
    })

    const processSseChunk = (text: string) => {
      if (!text) return
      if (status < 200 || status >= 300) {
        if (rawBuf.length < MAX_RAW_BUF_ERR_CHARS) {
          rawBuf += text.slice(0, MAX_RAW_BUF_ERR_CHARS - rawBuf.length)
        }
        return
      }
      sseParser.feed(text)
      if (!sawSseData && rawBuf.length < MAX_RAW_BUF_OK_CHARS) {
        rawBuf += text.slice(0, MAX_RAW_BUF_OK_CHARS - rawBuf.length)
      }
    }

    const handleStdoutText = (str: string) => {
      if (!str || settled) return
      if (!metaParsed) {
        rawBuf += str
        const nl = rawBuf.indexOf('\n')
        if (nl < 0) return
        const metaLine = rawBuf.slice(0, nl)
        const rest = rawBuf.slice(nl + 1)
        rawBuf = ''
        metaParsed = true
        try {
          const meta = JSON.parse(metaLine) as {
            status: number
            contentType: string | null
            retryAfter: string | null
          }
          status = meta.status
          contentType = meta.contentType
          retryAfterMs = parseRetryAfterHeaderMs(meta.retryAfter)
        } catch (err) {
          finishErr(new Error(`Invalid bun transport metadata: ${String(err)}`))
          return
        }
        if (rest.length > 0) {
          processSseChunk(rest)
        }
      } else {
        processSseChunk(str)
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      handleStdoutText(stdoutDecoder.decode(chunk, { stream: true }))
    })

    child.on('close', (code) => {
      if (settled) return
      const stderrTail = stderrDecoder.decode()
      if (stderrText.length < 1024 && stderrTail) {
        stderrText += stderrTail.slice(0, 1024 - stderrText.length)
      }
      const stdoutTail = stdoutDecoder.decode()
      if (stdoutTail) {
        handleStdoutText(stdoutTail)
        if (settled) return
      }
      if (!metaParsed) {
        finishErr(new Error(`bun fetch exited (${code ?? 'signal'}): ${stderrText.trim() || 'no response'}`))
        return
      }
      if (status < 200 || status >= 300) {
        finishOk({ status, contentType, retryAfterMs, rawErrorBody: rawBuf.slice(0, 1000) })
        return
      }
      if (sawSseData) {
        const postThink = extractPostThinkContent(assembledContent) ?? ''
        finishOk({ status, contentType, retryAfterMs, text: postThink.trim() })
        return
      }
      finishOk({ status, contentType, retryAfterMs, text: rawBuf.trim() })
    })

    child.stdin.on('error', () => {
      // Child may exit early on abort; handled by close/error listeners.
    })
    child.stdin.end(JSON.stringify({ url, headers, body }))
  })
}

export async function fetchOpenCodeFreeCatalog(signal?: AbortSignal): Promise<string[]> {
  const timeout = AbortSignal.timeout(5_000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const res = await fetch(OPENCODE_MODELS_URL, {
    headers: { accept: 'application/json' },
    signal: combined,
  })
  if (!res.ok) return [...DEFAULT_OPENCODE_FREE_MODELS]
  const data = (await res.json()) as {
    data?: Array<{
      id?: unknown
      cost?: { text?: { input?: { price?: unknown }; output?: { price?: unknown } } }
      api?: Record<string, unknown>
    }>
  }
  const discovered = new Set<string>(DEFAULT_OPENCODE_FREE_MODELS)
  for (const row of data.data ?? []) {
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!id) continue
    const free = row.cost?.text?.input?.price === 0 && row.cost?.text?.output?.price === 0
    const supportsChat = Boolean(row.api && 'chat-completions' in row.api)
    if (free && supportsChat) {
      discovered.add(id)
    }
  }
  return [...discovered]
}

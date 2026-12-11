import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCanonicalMcpDescription } from '../dist/adapter-classifiers.js'
import { buildDeltaPrompt } from '../dist/adapter-prompt.js'
import { McpBridgeServer } from '../dist/mcp-bridge.js'
import {
  SESSION_CONTEXT_TOOL_NAME,
  extractSessionContextSnapshot,
  formatRestoredSessionContext,
} from '../dist/session-context.js'
import { SessionSyncStore } from '../dist/session-sync.js'

async function postMcp(url, token, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  })
  assert.equal(res.status, 200)
  const text = await res.text()
  const ct = res.headers.get('content-type') ?? ''
  if (ct.includes('text/event-stream')) {
    const dataLine = text.split('\n').find(line => line.startsWith('data: '))
    assert.ok(dataLine, `expected SSE data line, got: ${text}`)
    return JSON.parse(dataLine.slice(6))
  }
  return JSON.parse(text)
}

test('buildCanonicalMcpDescription distinguishes Gemini cloud compaction from DSH compaction', () => {
  const desc = buildCanonicalMcpDescription('dsh')
  assert.match(desc, /<dsh-turn sid="…">/)
  assert.match(desc, /<dsh-user-message>/)
  assert.match(desc, /~~~~dsh-md/)
  assert.match(desc, /# Resuming from a compaction/)
  assert.match(desc, /get_session_context/)
  assert.match(desc, /AGENTS\.md/)
  assert.match(desc, /CLAUDE\.md/)
  assert.match(desc, /<dsh-turn kind="compact"/)
  assert.match(desc, /<compacted-summary>/)
})

test('extractSessionContextSnapshot preserves AGENTS.md and CLAUDE.md across DSH-side compaction', () => {
  const turn1 = extractSessionContextSnapshot({
    model: 'default',
    system: 'Follow Plan Mode when active.',
    messages: [
      {
        role: 'user',
        content: '<system-reminder>\nInstructions from: AGENTS.md\n严禁直接 kill 守护进程\n</system-reminder>',
        source: { kind: 'agent-instructions' },
      },
      {
        role: 'user',
        content: '<system-reminder>\nInstructions from: CLAUDE.md\nAlways run lint before push\n</system-reminder>',
        source: { kind: 'agent-instructions' },
      },
      {
        role: 'user',
        content: '<system-reminder>\nThe following information describes your current session:\nCurrent working directory: "/repo"\n</system-reminder>',
        source: { kind: 'runtime-context' },
      },
      {
        role: 'user',
        content: '<system-reminder>\n<available_skills>\n- `dsh-doc`: docs\n</available_skills>\n</system-reminder>',
      },
      { role: 'user', content: 'Fix bug' },
    ],
  })
  assert.ok(turn1)
  assert.equal(turn1.workspaceInstructions.length, 2)
  assert.match(turn1.workspaceInstructions[0], /AGENTS\.md/)
  assert.match(turn1.workspaceInstructions[1], /CLAUDE\.md/)
  assert.match(turn1.runtimeContext ?? '', /Current working directory/)
  assert.match(turn1.skillsCatalog ?? '', /<available_skills>/)
  assert.match(turn1.systemInstructions ?? '', /Plan Mode/)

  // After DSH-side compaction folds Turn 1 away, prior AGENTS.md / CLAUDE.md stay preserved.
  const afterDshCompaction = extractSessionContextSnapshot({
    model: 'default',
    system: 'Follow Plan Mode when active.\nNew developer constraint.',
    messages: [
      { role: 'user', content: '<compacted-summary>Summary</compacted-summary>' },
      { role: 'user', content: 'Continue work' },
    ],
  }, turn1)
  assert.ok(afterDshCompaction)
  assert.equal(afterDshCompaction.workspaceInstructions.length, 2)
  assert.match(afterDshCompaction.workspaceInstructions[0], /严禁直接 kill 守护进程/)
  assert.match(afterDshCompaction.workspaceInstructions[1], /Always run lint before push/)
  assert.match(afterDshCompaction.systemInstructions ?? '', /New developer constraint/)

  const formatted = formatRestoredSessionContext('sess-1', afterDshCompaction)
  assert.match(formatted, /<dsh-restored-context sid="sess-1">/)
  assert.match(formatted, /<dsh-workspace-instructions>/)
  assert.match(formatted, /<dsh-runtime-context>/)
  assert.match(formatted, /<dsh-available-skills>/)
  assert.match(formatted, /<dsh-system>/)
})

test('SessionSyncStore persists and reloads session context snapshots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gemini-ctx-'))
  try {
    const statePath = join(dir, 'session_sync.json')
    const store1 = new SessionSyncStore(statePath, 0)
    const snap = extractSessionContextSnapshot({
      model: 'default',
      messages: [
        {
          role: 'user',
          content: '<system-reminder>\nInstructions from: AGENTS.md\nPersist me\n</system-reminder>',
          source: { kind: 'agent-instructions' },
        },
      ],
    })
    assert.ok(snap)
    store1.updateSessionContext('sess-persist', snap)
    store1.flush()

    const store2 = new SessionSyncStore(statePath, 0)
    const reloaded = store2.getSessionContext('sess-persist')
    assert.ok(reloaded)
    assert.equal(reloaded.workspaceInstructions.length, 1)
    assert.match(reloaded.workspaceInstructions[0], /Persist me/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('McpBridgeServer exposes and locally serves get_session_context without executing host tools or turn fencing', async () => {
  let executeCalled = 0
  const srv = new McpBridgeServer('secret-token', {
    listTools: () => [
      {
        name: 'read',
        description: 'Read a file',
        inputSchema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
      },
    ],
    getSessionContext: (sid) => (
      sid === 'sess-cloud-compact'
        ? '<dsh-restored-context sid="sess-cloud-compact">AGENTS.md rules</dsh-restored-context>'
        : undefined
    ),
    executeTool: async () => {
      executeCalled++
      return { content: [{ type: 'text', text: 'host tool' }] }
    },
  })
  await srv.start()
  try {
    const listResp = await postMcp(srv.serverUrl, 'secret-token', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })
    const toolNames = listResp.result.tools.map(t => t.name)
    assert.ok(toolNames.includes('read'))
    assert.ok(toolNames.includes(SESSION_CONTEXT_TOOL_NAME))
    const ctxTool = listResp.result.tools.find(t => t.name === SESSION_CONTEXT_TOOL_NAME)
    assert.equal(ctxTool.annotations.readOnlyHint, true)
    assert.match(ctxTool.description, /# Resuming from a compaction/)
    assert.match(ctxTool.description, /DSH-side compaction/)
    assert.match(ctxTool.description, /Do NOT call this tool/)

    // Works even without _dsh_turn (or with a stale _dsh_turn from a compaction summary).
    const callResp = await postMcp(srv.serverUrl, 'secret-token', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: SESSION_CONTEXT_TOOL_NAME,
        arguments: { _dsh_sid: 'sess-cloud-compact', _dsh_turn: 'stale-nonce' },
      },
    })
    assert.equal(executeCalled, 0)
    assert.equal(callResp.result.isError, undefined)
    assert.match(callResp.result.content[0].text, /AGENTS\.md rules/)
  } finally {
    await srv.stop()
  }
})

test('buildDeltaPrompt separates <system-reminder> into <dsh-runtime-reminders> and isolates <dsh-user-message>', () => {
  const res = buildDeltaPrompt(
    {
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_struct',
      system: 'Custom developer instructions for DSH workspace.',
      messages: [
        {
          role: 'user',
          content: '请修复登录 bug\n<system-reminder>\nTime sampled: 2026-12-11T19:30:00+08:00\n</system-reminder>',
          source: { kind: 'user' },
        },
        {
          role: 'user',
          content: '<system-reminder>\nCurrent working directory: "/repo"\n</system-reminder>',
          source: { kind: 'runtime-context' },
        },
      ],
    },
    undefined,
    'dsh',
  )
  assert.match(res.text, /^<dsh-turn sid="sess_struct" turn="[0-9a-f]+" mcp="dsh" \/>/)
  assert.match(res.text, /<dsh-system>\nCustom developer instructions for DSH workspace\.\n<\/dsh-system>/)
  assert.match(res.text, /<dsh-runtime-reminders>[\s\S]*Time sampled: 2026-12-11T19:30:00\+08:00[\s\S]*Current working directory: "\/repo"[\s\S]*<\/dsh-runtime-reminders>/)
  assert.match(res.text, /<dsh-user-message>\n请修复登录 bug\n<\/dsh-user-message>$/)
  const userBlock = res.text.slice(res.text.indexOf('<dsh-user-message>'))
  assert.doesNotMatch(userBlock, /<system-reminder>/, 'user body must never be polluted by <system-reminder>')

  // Inline literal mention of `<system-reminder>` inside human prose must stay untouched.
  const literalRes = buildDeltaPrompt(
    {
      provider: 'gemini-desktop',
      model: 'Gemini 3.1 Pro',
      sessionId: 'sess_literal',
      messages: [
        {
          role: 'user',
          content: '帮我修一下 `<system-reminder>foo</system-reminder>` 的解析 bug',
          source: { kind: 'user' },
        },
      ],
    },
    undefined,
    'dsh',
  )
  assert.doesNotMatch(literalRes.text, /<dsh-runtime-reminders>/)
  assert.match(
    literalRes.text,
    /<dsh-user-message>\n帮我修一下 `<system-reminder>foo<\/system-reminder>` 的解析 bug\n<\/dsh-user-message>$/,
  )
})

test('canonical MCP description stays in sync between plugin TS and daemon Rust setup.rs', () => {
  const setupRs = readFileSync(new URL('../../crates/daemon/src/gemini/setup.rs', import.meta.url), 'utf8')
  const m = setupRs.match(/pub fn canonical_mcp_description\(server_name: &str\) -> String \{\s*format!\(\s*"([\s\S]*?)"\s*\)\s*\}/)
  assert.ok(m, 'canonical_mcp_description format string must exist in setup.rs')
  const rustTemplate = m[1]
    .replace(/\\\n\s*/g, '')
    .replace(/\\n/g, '\n')
    .replace(/\\"/g, '"')
    .replace(/\{server_name\}/g, 'dsh')
  assert.equal(buildCanonicalMcpDescription('dsh'), rustTemplate)
})

import type { McpToolResult } from './turn-bridge.js'

type Row = Record<string, unknown>

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isTask(row: unknown): row is Row {
  return isRow(row) && typeof row.id === 'string' && typeof row.subject === 'string'
    && typeof row.description === 'string' && Number.isSafeInteger(row.revision)
    && typeof row.status === 'string' && ['pending', 'in_progress', 'completed'].includes(row.status)
}

function summarize(row: Row): Row {
  const summary = { ...row }
  delete summary.description
  return summary
}

// DSH echoes the entire work order on every write and in every board row.
// Return state to Gemini without replaying other workers' instructions as
// tool output. Keep the journal, task_get, warnings and failures intact.
export function projectTeamReceipt(name: string, result: McpToolResult): McpToolResult {
  if (!['team_task_create', 'team_task_update', 'team_task_list'].includes(name)
    || result.isError || result.content.length !== 1) return result
  const block = result.content[0]
  if (block?.type !== 'text') return result
  let body: unknown
  try {
    body = JSON.parse(block.text)
  } catch {
    return result
  }
  if (!isRow(body)) return result
  let receipt: Row
  if (name === 'team_task_list') {
    if (!Array.isArray(body.tasks) || !body.tasks.every(isTask)) return result
    receipt = { ...body, tasks: body.tasks.map(summarize) }
  } else {
    if (!isTask(body)) return result
    receipt = summarize(body)
  }
  return { ...result, content: [{ ...block, text: JSON.stringify(receipt) }] }
}

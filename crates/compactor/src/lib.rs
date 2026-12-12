mod extract;
mod graph;
mod submodular;
mod tokenize;

use std::collections::HashSet;

use extract::{
    extract_state, ArchiveInfoInput, CompactionInput, FileStatus, FileTouchInfo, UnitRole,
};
use graph::compute_graph_signals;
use submodular::select_submodular_with_refinement;
use tokenize::{collapse_whitespace, truncate_chars};

pub use tokenize::tokenize_hybrid;

const DEFAULT_MAX_SUMMARY_CHARS: usize = 6_000;

fn format_archive_hint(archive: &ArchiveInfoInput) -> String {
    format!(
        "### 完整历史归档（按需回查）\n\
         - 本次压缩前的完整对话原文（共 {} 条消息、约 {} 行）已归档至：`{}`\n\
         - 若后续执行中对早期需求细节、具体代码片段、命令参数或完整报错堆栈有疑问，请直接用 `grep` 检索关键词或用 `read`（配合 `offset` / `limit`）回查该文件，切勿凭记忆猜测。",
        archive.message_count, archive.line_count, archive.path
    )
}

fn format_capped_list(items: &[String], budget: usize) -> String {
    let mut out = Vec::new();
    let mut used = 0usize;
    for item in items {
        let line = format!("- {item}");
        let line_len = line.chars().count();
        if !out.is_empty() && used + line_len + 1 > budget {
            break;
        }
        out.push(line);
        used += line_len + 1;
    }
    out.join("\n")
}

fn merge_prior_summaries(prior_summaries: &[String], budget: usize) -> String {
    if prior_summaries.is_empty() || budget == 0 {
        return String::new();
    }
    let mut seen = HashSet::new();
    let mut lines = Vec::new();
    let mut used = 0usize;
    let mut skip_section = false;

    for summary in prior_summaries.iter().rev() {
        for raw_line in summary.lines() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.starts_with('#') {
                skip_section = trimmed.contains("完整历史归档")
                    || trimmed.contains("当前任务进度")
                    || trimmed.contains("近期工具操作记录");
                continue;
            }
            if skip_section {
                continue;
            }
            let norm = collapse_whitespace(trimmed).to_lowercase();
            if !seen.insert(norm) {
                continue;
            }
            let formatted = if trimmed.starts_with("- ") {
                trimmed.to_string()
            } else {
                format!("- {trimmed}")
            };
            let len = formatted.chars().count();
            if !lines.is_empty() && used + len + 1 > budget {
                break;
            }
            lines.push(formatted);
            used += len + 1;
        }
        if used >= budget {
            break;
        }
    }
    lines.join("\n")
}

fn format_file_status(info: &FileTouchInfo) -> String {
    let label = match info.status {
        FileStatus::Added => "新增",
        FileStatus::Deleted => "已删除",
        FileStatus::Modified => "已修改",
        FileStatus::Read => "已读取",
    };
    let actions: Vec<&str> = info.actions.iter().map(String::as_str).collect();
    format!("{label}: {}", actions.join(", "))
}

pub fn compact_messages(input: &CompactionInput) -> String {
    let max_chars = input
        .max_chars
        .unwrap_or(DEFAULT_MAX_SUMMARY_CHARS)
        .max(1_200);
    let state = extract_state(input);

    let archive_block = input
        .archive_info
        .as_ref()
        .map(format_archive_hint)
        .unwrap_or_default();
    let effective_budget = max_chars
        .saturating_sub(if archive_block.is_empty() {
            0
        } else {
            archive_block.chars().count() + 2
        })
        .max(900);

    let constraint_budget = (effective_budget * 15) / 100;
    let todo_budget = (effective_budget * 12) / 100;
    let prior_budget = (effective_budget * 18) / 100;
    let file_budget = (effective_budget * 16) / 100;
    let error_budget = (effective_budget * 10) / 100;
    let tool_budget = (effective_budget * 8) / 100;

    let constraint_slice_start = state.side_constraints.len().saturating_sub(10);
    let constraint_block = if state.side_constraints.is_empty() {
        String::new()
    } else {
        format_capped_list(
            &state.side_constraints[constraint_slice_start..],
            constraint_budget,
        )
    };

    let todo_block = match &state.latest_todos {
        Some(todos) if !todos.is_empty() => {
            let items: Vec<String> = todos
                .iter()
                .map(|t| {
                    let mark = match t.status.as_str() {
                        "completed" => "[x]",
                        "in_progress" => "[/]",
                        _ => "[ ]",
                    };
                    format!("{mark} {}", t.content)
                })
                .collect();
            format_capped_list(&items, todo_budget)
        }
        _ => String::new(),
    };

    let prior_block = merge_prior_summaries(&state.prior_summaries, prior_budget);

    let mut file_entries: Vec<(&String, &FileTouchInfo)> = state.touched_files.iter().collect();
    file_entries.sort_by_key(|(fp, info)| {
        let rank = match info.status {
            FileStatus::Added | FileStatus::Modified | FileStatus::Deleted => 0u8,
            FileStatus::Read => 1u8,
        };
        (rank, (*fp).as_str())
    });
    let file_items: Vec<String> = file_entries
        .into_iter()
        .take(35)
        .map(|(fp, info)| format!("`{fp}` [{}]", format_file_status(info)))
        .collect();
    let file_block = if file_items.is_empty() {
        String::new()
    } else {
        format_capped_list(&file_items, file_budget)
    };

    let unresolved: Vec<String> = state
        .error_trails
        .iter()
        .filter(|e| !e.resolved)
        .map(|e| e.snippet.clone())
        .collect();
    let resolved_count = state.error_trails.len() - unresolved.len();
    let error_items: Vec<String> = if !unresolved.is_empty() {
        let start = unresolved.len().saturating_sub(6);
        unresolved[start..].to_vec()
    } else if resolved_count > 0 {
        vec![format!(
            "前期 {resolved_count} 条构建/测试/工具报错均已在后续执行中验证通过。"
        )]
    } else {
        Vec::new()
    };
    let error_block = if error_items.is_empty() {
        String::new()
    } else {
        format_capped_list(&error_items, error_budget)
    };

    let tool_start = state.recent_tool_actions.len().saturating_sub(8);
    let tool_items: Vec<String> = state.recent_tool_actions[tool_start..]
        .iter()
        .map(|a| format!("`{a}`"))
        .collect();
    let tool_block = if tool_items.is_empty() {
        String::new()
    } else {
        format_capped_list(&tool_items, tool_budget)
    };

    let fixed_used = constraint_block.chars().count()
        + todo_block.chars().count()
        + prior_block.chars().count()
        + file_block.chars().count()
        + error_block.chars().count()
        + tool_block.chars().count()
        + 260;
    let core_budget = effective_budget.saturating_sub(fixed_used).max(800);

    let signals = compute_graph_signals(&state.units);
    let selected_indices = select_submodular_with_refinement(&state.units, &signals, core_budget);

    let mut sections = Vec::new();
    if !constraint_block.is_empty() {
        sections.push(format!("### 硬性约束与用户偏好\n{constraint_block}"));
    }
    if !todo_block.is_empty() {
        sections.push(format!("### 当前任务进度\n{todo_block}"));
    }
    if !prior_block.is_empty() {
        sections.push(format!("### 既有检查点基线\n{prior_block}"));
    }
    if !selected_indices.is_empty() {
        let lines: Vec<String> = selected_indices
            .into_iter()
            .map(|idx| {
                let u = &state.units[idx];
                let tag = match u.role {
                    UnitRole::User => "用户",
                    UnitRole::Assistant => "进展",
                };
                format!("- [{tag}] {}", u.text)
            })
            .collect();
        sections.push(format!("### 核心目标与关键进展\n{}", lines.join("\n")));
    }
    if !file_block.is_empty() {
        sections.push(format!("### 已触达与修改的文件\n{file_block}"));
    }
    if !error_block.is_empty() {
        sections.push(format!("### 近期报错与异常输出\n{error_block}"));
    }
    if !tool_block.is_empty() {
        sections.push(format!("### 近期工具操作记录\n{tool_block}"));
    }

    let mut body = if sections.is_empty() {
        "会话已完成上下文检查点归档，可按最新指令继续执行。".to_string()
    } else {
        sections.join("\n\n")
    };
    if body.chars().count() > effective_budget {
        body = truncate_chars(&body, effective_budget);
    }
    if !archive_block.is_empty() {
        return format!("{body}\n\n{archive_block}");
    }
    body
}

pub fn compact_messages_json(input_json: &str) -> Result<String, String> {
    let input: CompactionInput = serde_json::from_str(input_json)
        .map_err(|e| format!("invalid compaction input json: {e}"))?;
    Ok(compact_messages(&input))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hybrid_tokenizer_splits_cjk_and_code_identifiers() {
        let tokens = tokenize_hybrid(
            "请修复 buildAdvancedLocalCompactionSummary 和 snake_case_helper 的中文分词",
        );
        assert!(tokens
            .iter()
            .any(|t| t == "buildadvancedlocalcompactionsummary"));
        assert!(tokens.iter().any(|t| t == "compaction"));
        assert!(tokens.iter().any(|t| t == "helper"));
        assert!(tokens
            .iter()
            .any(|t| t.contains("分词") || t.contains("中文")));
    }

    #[test]
    fn compacts_apply_patch_todos_disambiguates_errors_and_deduplicates_chatter() {
        let mut msgs = vec![
            json!({
                "role": "user",
                "content": "严禁直接 kill 正在运行的 daemon 进程。请用 apply_patch 升级压缩器。"
            }),
            json!({
                "role": "assistant",
                "content": "收到，我将解析 apply_patch、todo_write 并进行报错消歧。"
            }),
            json!({
                "role": "assistant",
                "content": [
                    {
                        "type": "tool-call",
                        "id": "t_todo",
                        "name": "todo_write",
                        "arguments": serde_json::to_string(&json!({
                            "todos": [
                                {"content": "实现 Rust 压缩器", "status": "completed"},
                                {"content": "接入 N-API", "status": "in_progress"}
                            ]
                        })).unwrap()
                    },
                    {
                        "type": "tool-call",
                        "id": "t_patch",
                        "name": "apply_patch",
                        "arguments": serde_json::to_string(&json!({
                            "input": "*** Begin Patch\n*** Add File: crates/compactor/src/lib.rs\n+pub fn ok() {}\n*** Update File: plugin/src/local-compactor.ts\n*** Delete File: plugin/src/old.ts\n*** End Patch"
                        })).unwrap()
                    },
                    {
                        "type": "tool-call",
                        "id": "t_build_1",
                        "name": "bash",
                        "arguments": serde_json::to_string(&json!({"command": "cd plugin && pnpm build"})).unwrap()
                    }
                ]
            }),
            json!({
                "role": "tool",
                "toolCallId": "t_build_1",
                "isError": true,
                "content": "error TS2345: Type mismatch\n[exit code: 2]"
            }),
            json!({
                "role": "assistant",
                "content": [
                    {
                        "type": "tool-call",
                        "id": "t_build_2",
                        "name": "bash",
                        "arguments": serde_json::to_string(&json!({"command": "cd plugin && pnpm build"})).unwrap()
                    },
                    {
                        "type": "tool-call",
                        "id": "t_lint_1",
                        "name": "bash",
                        "arguments": serde_json::to_string(&json!({"command": "./scripts/lint.sh"})).unwrap()
                    }
                ]
            }),
            json!({
                "role": "tool",
                "toolCallId": "t_build_2",
                "isError": false,
                "content": "built ok\n[exit code: 0]"
            }),
            json!({
                "role": "tool",
                "toolCallId": "t_lint_1",
                "isError": true,
                "content": "clippy error: unused variable x\n[exit code: 1]"
            }),
        ];

        for i in 0..35 {
            msgs.push(json!({
                "role": "assistant",
                "content": format!("正在检查第 {i} 批日志，目前构建输出正常，没有发现异常。")
            }));
        }

        let payload = json!({
            "messages": msgs,
            "maxChars": 3200,
            "archiveInfo": {
                "path": "/tmp/deepgemini-compaction/sess_rs/compact-1.md",
                "messageCount": 42,
                "lineCount": 180
            }
        });
        let out = compact_messages_json(&payload.to_string()).unwrap();
        assert!(out.contains("严禁直接 kill"));
        assert!(out.contains("[x] 实现 Rust 压缩器"));
        assert!(out.contains("[/] 接入 N-API"));
        assert!(out.contains("crates/compactor/src/lib.rs"));
        assert!(out.contains("新增: apply_patch"));
        assert!(out.contains("plugin/src/old.ts"));
        assert!(out.contains("已删除: apply_patch"));
        assert!(
            !out.contains("TS2345"),
            "resolved error should be filtered out"
        );
        assert!(out.contains("clippy error: unused variable x"));
        assert!(out.contains("解析 apply_patch、todo_write"));
        assert!(out.contains("/tmp/deepgemini-compaction/sess_rs/compact-1.md"));
        let repeat_count = out.matches("正在检查第 ").count();
        assert!(
            repeat_count <= 2,
            "expected repetitive chatter deduplicated, got {repeat_count}"
        );
    }

    #[test]
    fn ignores_read_tool_code_errors_exit_zero_stderr_headings_and_filler() {
        let msgs = vec![
            json!({"role": "user", "content": "请修复编译问题。可以做吗"}),
            json!({
                "role": "assistant",
                "content": "### 1. 实现方案\n- 修改 `crates/compactor/src/extract.rs` 以避免误报。\n需要我现在直接改并补上单测吗？"
            }),
            json!({
                "role": "assistant",
                "content": [
                    {
                        "type": "tool-call",
                        "id": "t_read",
                        "name": "read",
                        "arguments": serde_json::to_string(&json!({"file_path": "crates/compactor/src/lib.rs"})).unwrap()
                    },
                    {
                        "type": "tool-call",
                        "id": "t_cargo",
                        "name": "bash",
                        "arguments": serde_json::to_string(&json!({"command": "cargo test --workspace"})).unwrap()
                    }
                ]
            }),
            json!({
                "role": "tool",
                "toolCallId": "t_read",
                "isError": false,
                "content": "330: \"content\": \"error TS2345: Type mismatch\\n[exit code: 2]\""
            }),
            json!({
                "role": "tool",
                "toolCallId": "t_cargo",
                "isError": false,
                "content": "[stderr]\n   Compiling proc-macro-error-attr3 v3.1.1\n   Compiling objc2-exception-helper v0.1.1\n[status: completed, exit code: 0]"
            }),
        ];
        let payload = json!({"messages": msgs, "maxChars": 2400});
        let out = compact_messages_json(&payload.to_string()).unwrap();
        assert!(
            !out.contains("### 近期报错与异常输出"),
            "read/exit-0 should not trigger error trail: {out}"
        );
        assert!(!out.contains("proc-macro-error-attr3"));
        assert!(!out.contains("### 1. 实现方案"));
        assert!(!out.contains("需要我现在直接改并补上单测吗"));
        assert!(out.contains("crates/compactor/src/extract.rs"));
    }
}

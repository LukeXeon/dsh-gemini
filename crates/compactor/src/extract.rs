use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use serde::Deserialize;
use serde_json::Value;

use crate::tokenize::{
    collapse_whitespace, extract_char_ngrams, extract_code_entities, split_into_units,
    tokenize_hybrid, truncate_chars,
};

const SUMMARY_OPEN_TAG: &str = "<compacted-summary>";
const SUMMARY_CLOSE_TAG: &str = "</compacted-summary>";
const COMPACTION_INSTRUCTION_MARKER: &str = "上下文压缩检查点";
const MAX_CANDIDATE_UNITS: usize = 2_500;

static SYS_REMINDER_RE: OnceLock<Regex> = OnceLock::new();
static RUNTIME_CTX_RE: OnceLock<Regex> = OnceLock::new();
static CONSTRAINT_RES: OnceLock<Vec<Regex>> = OnceLock::new();
static WRITE_TOOL_RE: OnceLock<Regex> = OnceLock::new();
static PATH_KEY_RE: OnceLock<Regex> = OnceLock::new();
static PATH_VALUE_RE: OnceLock<Regex> = OnceLock::new();
static EXIT_ZERO_RE: OnceLock<Regex> = OnceLock::new();
static EXIT_NONZERO_RE: OnceLock<Regex> = OnceLock::new();
static TOOL_ERR_RE: OnceLock<Regex> = OnceLock::new();
static FILLER_UNIT_RE: OnceLock<Regex> = OnceLock::new();
static ENTITY_BOOST_PATH_RE: OnceLock<Regex> = OnceLock::new();
static ENTITY_BOOST_KW_RE: OnceLock<Regex> = OnceLock::new();
static ENTITY_BOOST_NUM_RE: OnceLock<Regex> = OnceLock::new();

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveInfoInput {
    pub path: String,
    pub message_count: usize,
    pub line_count: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionInput {
    pub messages: Vec<RawMessage>,
    #[serde(default)]
    pub max_chars: Option<usize>,
    #[serde(default)]
    pub legacy_fake_summary: Option<String>,
    #[serde(default)]
    pub archive_info: Option<ArchiveInfoInput>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawMessage {
    pub role: String,
    #[serde(default)]
    pub content: Value,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub is_error: Option<bool>,
    #[serde(default)]
    pub source: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnitRole {
    User,
    Assistant,
}

#[derive(Debug, Clone)]
pub struct SemanticUnit {
    pub idx: usize,
    pub role: UnitRole,
    pub text: String,
    pub tokens: Vec<String>,
    pub token_set: HashSet<String>,
    pub char_ngrams: Vec<String>,
    pub entities: HashSet<String>,
    pub domain_prior: f64,
}

#[derive(Debug, Clone)]
pub struct TodoEntry {
    pub content: String,
    pub status: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileStatus {
    Read,
    Modified,
    Added,
    Deleted,
}

#[derive(Debug, Clone)]
pub struct FileTouchInfo {
    pub status: FileStatus,
    pub actions: BTreeSet<String>,
}

#[derive(Debug, Clone)]
pub struct ErrorTrailEntry {
    pub resolution_key: String,
    pub snippet: String,
    pub resolved: bool,
}

#[derive(Debug, Clone)]
struct ToolCallMeta {
    resolution_key: String,
    label: String,
}

pub struct ExtractedState {
    pub prior_summaries: Vec<String>,
    pub side_constraints: Vec<String>,
    pub latest_todos: Option<Vec<TodoEntry>>,
    pub touched_files: BTreeMap<String, FileTouchInfo>,
    pub error_trails: Vec<ErrorTrailEntry>,
    pub recent_tool_actions: Vec<String>,
    pub units: Vec<SemanticUnit>,
}

fn strip_reminders(text: &str) -> String {
    let r1 = SYS_REMINDER_RE
        .get_or_init(|| Regex::new(r"(?is)<system-reminder>[\s\S]*?</system-reminder>").unwrap());
    let r2 = RUNTIME_CTX_RE.get_or_init(|| {
        Regex::new(r"(?is)<dsh-runtime-context>[\s\S]*?</dsh-runtime-context>").unwrap()
    });
    let step1 = r1.replace_all(text, "");
    let step2 = r2.replace_all(&step1, "");
    step2.trim().to_string()
}

fn extract_plain_text(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.trim().to_string();
    }
    if let Some(arr) = content.as_array() {
        let mut out = Vec::new();
        for item in arr {
            if item.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(t) = item.get("text").and_then(Value::as_str) {
                    let trimmed = t.trim();
                    if !trimmed.is_empty() {
                        out.push(trimmed);
                    }
                }
            }
        }
        return out.join("\n").trim().to_string();
    }
    String::new()
}

fn extract_compacted_body(text: &str) -> Option<&str> {
    let start = text.find(SUMMARY_OPEN_TAG)?;
    let end = text.rfind(SUMMARY_CLOSE_TAG)?;
    if end <= start {
        return None;
    }
    Some(text[start + SUMMARY_OPEN_TAG.len()..end].trim())
}

fn is_side_constraint_sentence(sentence: &str) -> bool {
    let len = sentence.chars().count();
    if !(8..=320).contains(&len) {
        return false;
    }
    let res = CONSTRAINT_RES.get_or_init(|| {
        vec![
            Regex::new(r"(?:严禁|禁止|千万不要|绝对不要|不要|别|切勿|不得|不可|不能|无需|不需要|不要改|不动|保持不动)").unwrap(),
            Regex::new(r"(?:必须|务必|一定要|只能|仅限|仅仅|始终|永远|优先|严格|强制|确保)").unwrap(),
            Regex::new(r"(?i)\b(?:never|must\s+not|do\s+not|don't|cannot|can't|avoid|forbid|strictly|always|must|only\s+use|without\s+modifying)\b").unwrap(),
        ]
    });
    res.iter().any(|re| re.is_match(sentence))
}

fn collect_generic_paths(val: &Value, depth: usize, out: &mut Vec<String>) {
    if depth > 2 {
        return;
    }
    let key_re = PATH_KEY_RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:file_?path|path|target_?file|dest|src|source|destination|cwd|workdir)$",
        )
        .unwrap()
    });
    let val_re = PATH_VALUE_RE
        .get_or_init(|| Regex::new(r"(?:^/|^\.{1,2}/|[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)").unwrap());

    if let Some(obj) = val.as_object() {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                let trimmed = s.trim();
                if trimmed.is_empty() || trimmed.len() > 260 || trimmed.contains('\n') {
                    continue;
                }
                let lower = trimmed.to_ascii_lowercase();
                if key_re.is_match(k)
                    || (val_re.is_match(trimmed)
                        && !lower.starts_with("http://")
                        && !lower.starts_with("https://"))
                {
                    out.push(trimmed.to_string());
                }
            } else if let Some(arr) = v.as_array() {
                for item in arr.iter().take(12) {
                    if let Some(s) = item.as_str() {
                        let trimmed = s.trim();
                        if trimmed.len() <= 260 && val_re.is_match(trimmed) {
                            out.push(trimmed.to_string());
                        }
                    } else if item.is_object() {
                        collect_generic_paths(item, depth + 1, out);
                    }
                }
            }
        }
    }
}

fn extract_apply_patch_files(patch_input: &str) -> Vec<(String, FileStatus)> {
    let mut out = Vec::new();
    for line in patch_input.lines() {
        let trimmed = line.trim();
        if let Some(fp) = trimmed.strip_prefix("*** Add File:") {
            let fp = fp.trim();
            if !fp.is_empty() {
                out.push((fp.to_string(), FileStatus::Added));
            }
        } else if let Some(fp) = trimmed.strip_prefix("*** Update File:") {
            let fp = fp.trim();
            if !fp.is_empty() {
                out.push((fp.to_string(), FileStatus::Modified));
            }
        } else if let Some(fp) = trimmed.strip_prefix("*** Delete File:") {
            let fp = fp.trim();
            if !fp.is_empty() {
                out.push((fp.to_string(), FileStatus::Deleted));
            }
        } else if let Some(fp) = trimmed.strip_prefix("*** Move to:") {
            let fp = fp.trim();
            if !fp.is_empty() {
                out.push((fp.to_string(), FileStatus::Modified));
            }
        }
    }
    out
}

fn extract_todo_snapshot(args: &Value) -> Option<Vec<TodoEntry>> {
    let arr = args.get("todos")?.as_array()?;
    let mut out = Vec::new();
    for item in arr {
        let content = item
            .get("content")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if content.is_empty() {
            continue;
        }
        let status = match item
            .get("status")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("pending")
        {
            "completed" => "completed",
            "in_progress" => "in_progress",
            _ => "pending",
        };
        out.push(TodoEntry {
            content: content.to_string(),
            status: status.to_string(),
        });
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn derive_tool_resolution_key(tool_name: &str, args: &Value) -> ToolCallMeta {
    let lower_tool = tool_name.to_ascii_lowercase();
    if lower_tool == "bash" {
        if let Some(cmd) = args.get("command").and_then(Value::as_str) {
            let trimmed = cmd.trim();
            let lc = trimmed.to_ascii_lowercase();
            if lc.contains("cargo test")
                || lc.contains("pnpm test")
                || lc.contains("pytest")
                || lc.contains("vitest")
                || lc.contains("jest")
                || lc.contains("node --test")
            {
                return ToolCallMeta {
                    resolution_key: "bash:test".to_string(),
                    label: "bash(test)".to_string(),
                };
            }
            if lc.contains("pnpm build")
                || lc.contains("cargo build")
                || lc.contains("cargo check")
                || lc.contains("tsc")
                || lc.contains("vite build")
            {
                return ToolCallMeta {
                    resolution_key: "bash:build".to_string(),
                    label: "bash(build)".to_string(),
                };
            }
            if lc.contains("lint")
                || lc.contains("clippy")
                || lc.contains("oxlint")
                || lc.contains("eslint")
                || lc.contains("cargo fmt")
            {
                return ToolCallMeta {
                    resolution_key: "bash:lint".to_string(),
                    label: "bash(lint)".to_string(),
                };
            }
            if lc.contains("git push")
                || lc.contains("git commit")
                || lc.contains("git pull")
                || lc.contains("git rebase")
            {
                return ToolCallMeta {
                    resolution_key: "bash:git".to_string(),
                    label: "bash(git)".to_string(),
                };
            }
            let first = trimmed.split_whitespace().next().unwrap_or("bash");
            return ToolCallMeta {
                resolution_key: format!("bash:{}", first.to_ascii_lowercase()),
                label: format!("bash({first})"),
            };
        }
    }
    let mut paths = Vec::new();
    collect_generic_paths(args, 0, &mut paths);
    if let Some(first) = paths.first() {
        return ToolCallMeta {
            resolution_key: format!("{lower_tool}:{first}"),
            label: format!("{tool_name}({first})"),
        };
    }
    ToolCallMeta {
        resolution_key: lower_tool,
        label: tool_name.to_string(),
    }
}

fn is_read_only_inspection_tool(resolution_key: &str) -> bool {
    let tool = resolution_key.split(':').next().unwrap_or("");
    matches!(
        tool,
        "read"
            | "grep"
            | "glob"
            | "read_image"
            | "list_agents"
            | "job_list"
            | "get_session_context"
            | "web_fetch"
            | "cordis_inspect"
            | "get_goal"
    )
}

fn is_conversational_filler(text: &str, role: UnitRole) -> bool {
    let t = text.trim();
    let chars = t.chars().count();
    if chars <= 2 {
        return true;
    }
    let filler_re = FILLER_UNIT_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:可以做吗|好[的吧]|收到|继续|对|嗯|行|没问题|ok|okay|yes|sure|done|thanks?|需要我现在.{0,36}吗[？?]?|要不要(?:现在)?.{0,36}[？?]?|完全可以做.{0,20}|会拼出类似下面这样的.{0,20})$").unwrap()
    });
    if filler_re
        .is_match(t.trim_matches(|c| matches!(c, '*' | ' ' | '。' | '？' | '?' | '！' | '!')))
    {
        return true;
    }
    if role == UnitRole::Assistant
        && chars <= 42
        && (t.ends_with('？') || t.ends_with('?'))
        && (t.contains("需要我") || t.contains("要不要") || t.contains("是否需要"))
    {
        return true;
    }
    false
}

fn compute_domain_prior(
    text: &str,
    role: UnitRole,
    turn_order: usize,
    total_turns: usize,
    entity_count: usize,
) -> f64 {
    let progress = if total_turns > 1 {
        turn_order as f64 / (total_turns - 1) as f64
    } else {
        1.0
    };
    let position_boost = (if progress <= 0.15 { 0.35 } else { 0.0 }) + 0.65 * progress.powf(1.4);
    let role_boost = match role {
        UnitRole::User => 0.25,
        UnitRole::Assistant => 0.10,
    };

    let mut entity_boost = (entity_count.min(4) as f64) * 0.09;
    if text.contains('`') {
        entity_boost += 0.12;
    }
    let path_re = ENTITY_BOOST_PATH_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:/[\w.-]+){2,}|\b[\w-]+\.(?:ts|tsx|rs|js|mjs|json|md|sh|toml|yml)\b")
            .unwrap()
    });
    if path_re.is_match(text) {
        entity_boost += 0.15;
    }
    let kw_re = ENTITY_BOOST_KW_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:error|fail|exit code|fix|bug|commit|push|test|lint|错误|失败|修复|提交|测试|根因|方案)").unwrap()
    });
    if kw_re.is_match(text) {
        entity_boost += 0.15;
    }
    let num_re = ENTITY_BOOST_NUM_RE
        .get_or_init(|| Regex::new(r"\b\d+(?:\.\d+)?(?:ms|s|%|px|k|MB|GB)?\b").unwrap());
    if num_re.is_match(text) {
        entity_boost += 0.06;
    }
    1.0 + position_boost + role_boost + entity_boost
}

fn cap_candidates(units: Vec<SemanticUnit>) -> Vec<SemanticUnit> {
    if units.len() <= MAX_CANDIDATE_UNITS {
        return units;
    }
    let head_count = 350;
    let tail_count = 950;
    let mid_budget = MAX_CANDIDATE_UNITS - head_count - tail_count;
    let total = units.len();
    let mid_len = total - head_count - tail_count;
    let mut kept = Vec::with_capacity(MAX_CANDIDATE_UNITS);
    for u in units.iter().take(head_count) {
        kept.push(u.clone());
    }
    let step = mid_len as f64 / mid_budget as f64;
    for i in 0..mid_budget {
        let idx = head_count + ((i as f64 * step) as usize).min(mid_len.saturating_sub(1));
        kept.push(units[idx].clone());
    }
    for u in units.iter().skip(total - tail_count) {
        kept.push(u.clone());
    }
    for (idx, u) in kept.iter_mut().enumerate() {
        u.idx = idx;
    }
    kept
}

pub fn extract_state(input: &CompactionInput) -> ExtractedState {
    let write_re = WRITE_TOOL_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:write|edit|patch|apply|create|delete|remove|move|rename|save|update)")
            .unwrap()
    });
    let exit_zero_re = EXIT_ZERO_RE
        .get_or_init(|| Regex::new(r"(?i)\[(?:status:\s*completed,\s*)?exit code:\s*0\]").unwrap());
    let exit_nonzero_re = EXIT_NONZERO_RE.get_or_init(|| {
        Regex::new(r"(?i)\[(?:status:\s*[^,\]]+,\s*)?exit code:\s*[1-9]\d*\]").unwrap()
    });
    let err_re = TOOL_ERR_RE.get_or_init(|| {
        Regex::new(r"(?im)(?:^error(?:\[E\d+\])?:|^fatal:|^panic(?:ked)?\b|^exception:|^traceback\b|^ERR!|^npm ERR!|\berror TS\d{4}:|\b(?:TypeError|ReferenceError|SyntaxError|AssertionError):|\btest result:\s*FAILED\b|\bfail\s+[1-9]\d*\b)").unwrap()
    });

    let mut prior_summaries = Vec::new();
    let mut side_constraints = Vec::new();
    let mut seen_constraints = HashSet::new();
    let mut touched_files: BTreeMap<String, FileTouchInfo> = BTreeMap::new();
    let mut tool_call_meta: HashMap<String, ToolCallMeta> = HashMap::new();
    let mut error_trails: Vec<ErrorTrailEntry> = Vec::new();
    let mut recent_tool_actions = Vec::new();
    let mut latest_todos = None;
    let mut raw_units: Vec<(UnitRole, String, usize)> = Vec::new();

    let mut record_file = |fp: &str, tool_name: &str, explicit: Option<FileStatus>| {
        let clean = fp.trim();
        if clean.is_empty() {
            return;
        }
        let entry = touched_files
            .entry(clean.to_string())
            .or_insert_with(|| FileTouchInfo {
                status: FileStatus::Read,
                actions: BTreeSet::new(),
            });
        entry.actions.insert(tool_name.to_string());
        if let Some(st) = explicit {
            entry.status = st;
        } else if write_re.is_match(tool_name) && entry.status == FileStatus::Read {
            entry.status = FileStatus::Modified;
        }
    };

    let mut turn_counter = 0usize;
    for m in &input.messages {
        match m.role.as_str() {
            "system" | "developer" => continue,
            "tool" => {
                let raw_tool = strip_reminders(&extract_plain_text(&m.content));
                let call_id = m.tool_call_id.as_deref().or_else(|| {
                    m.source
                        .as_ref()
                        .and_then(|s| s.get("callId"))
                        .and_then(Value::as_str)
                });
                let meta = call_id.and_then(|id| tool_call_meta.get(id));
                let res_key = meta
                    .map(|mt| mt.resolution_key.as_str())
                    .unwrap_or("tool:generic");
                let is_read_only = is_read_only_inspection_tool(res_key);
                let explicit_exit_zero = !raw_tool.is_empty() && exit_zero_re.is_match(&raw_tool);
                let explicit_exit_nonzero =
                    !raw_tool.is_empty() && exit_nonzero_re.is_match(&raw_tool);
                let is_failure = if m.is_error.unwrap_or(false) {
                    true
                } else if is_read_only || explicit_exit_zero {
                    false
                } else {
                    explicit_exit_nonzero || (!raw_tool.is_empty() && err_re.is_match(&raw_tool))
                };

                if is_failure && !raw_tool.is_empty() {
                    let lines: Vec<&str> = raw_tool
                        .lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .collect();
                    let err_line = lines.iter().copied().find(|l| err_re.is_match(l));
                    let head_line = lines.first().copied().unwrap_or(raw_tool.as_str());
                    let snippet = match err_line {
                        Some(el) if el != head_line => format!("{head_line} | {el}"),
                        _ => lines
                            .iter()
                            .take(2)
                            .copied()
                            .collect::<Vec<_>>()
                            .join(" | "),
                    };
                    let combined = match meta {
                        Some(mt) => format!("[{}] {}", mt.label, snippet),
                        None => snippet,
                    };
                    error_trails.push(ErrorTrailEntry {
                        resolution_key: res_key.to_string(),
                        snippet: truncate_chars(&combined, 220),
                        resolved: false,
                    });
                } else if !is_failure {
                    if let Some(mt) = meta {
                        for entry in &mut error_trails {
                            if !entry.resolved && entry.resolution_key == mt.resolution_key {
                                entry.resolved = true;
                            }
                        }
                    }
                }
            }
            "user" => {
                let raw = extract_plain_text(&m.content);
                if raw.is_empty() || raw.contains(COMPACTION_INSTRUCTION_MARKER) {
                    continue;
                }
                if let Some(prev) = extract_compacted_body(&raw) {
                    if !prev.is_empty() && input.legacy_fake_summary.as_deref() != Some(prev) {
                        prior_summaries.push(prev.to_string());
                    }
                    continue;
                }
                let cleaned = strip_reminders(&raw);
                if cleaned.is_empty() {
                    continue;
                }
                let order = turn_counter;
                turn_counter += 1;
                for sent in split_into_units(&cleaned) {
                    if is_side_constraint_sentence(&sent) {
                        let norm = collapse_whitespace(&sent).to_lowercase();
                        if seen_constraints.insert(norm) {
                            side_constraints.push(sent.clone());
                        }
                    }
                    raw_units.push((UnitRole::User, sent, order));
                }
            }
            "assistant" => {
                let order = turn_counter;
                turn_counter += 1;
                if let Some(s) = m.content.as_str() {
                    let cleaned = strip_reminders(s);
                    if !cleaned.is_empty() {
                        for sent in split_into_units(&cleaned) {
                            raw_units.push((UnitRole::Assistant, sent, order));
                        }
                    }
                    continue;
                }
                if let Some(arr) = m.content.as_array() {
                    for b in arr {
                        match b.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                if let Some(t) = b.get("text").and_then(Value::as_str) {
                                    let cleaned = strip_reminders(t);
                                    for sent in split_into_units(&cleaned) {
                                        raw_units.push((UnitRole::Assistant, sent, order));
                                    }
                                }
                            }
                            Some("tool-call") => {
                                let name = b.get("name").and_then(Value::as_str).unwrap_or("tool");
                                let raw_args =
                                    b.get("arguments").and_then(Value::as_str).unwrap_or("{}");
                                match serde_json::from_str::<Value>(raw_args) {
                                    Ok(args) if args.is_object() => {
                                        if name == "apply_patch" {
                                            if let Some(patch_in) =
                                                args.get("input").and_then(Value::as_str)
                                            {
                                                for (fp, st) in extract_apply_patch_files(patch_in)
                                                {
                                                    record_file(&fp, name, Some(st));
                                                }
                                            }
                                        } else {
                                            let mut paths = Vec::new();
                                            collect_generic_paths(&args, 0, &mut paths);
                                            for fp in paths {
                                                record_file(&fp, name, None);
                                            }
                                        }
                                        if name == "todo_write" {
                                            if let Some(todos) = extract_todo_snapshot(&args) {
                                                latest_todos = Some(todos);
                                            }
                                        }
                                        let meta = derive_tool_resolution_key(name, &args);
                                        if let Some(id) = b.get("id").and_then(Value::as_str) {
                                            tool_call_meta.insert(id.to_string(), meta);
                                        }
                                        let preview = collapse_whitespace(&args.to_string());
                                        recent_tool_actions.push(format!(
                                            "{name}({})",
                                            truncate_chars(&preview, 130)
                                        ));
                                    }
                                    _ => recent_tool_actions.push(name.to_string()),
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let total_turns = turn_counter.max(1);
    let built_units: Vec<SemanticUnit> = raw_units
        .into_iter()
        .filter(|(role, text, _)| !is_conversational_filler(text, *role))
        .enumerate()
        .map(|(idx, (role, text, turn_order))| {
            let tokens = tokenize_hybrid(&text);
            let token_set: HashSet<String> = tokens.iter().cloned().collect();
            let char_ngrams = extract_char_ngrams(&text);
            let entities = extract_code_entities(&text);
            let domain_prior =
                compute_domain_prior(&text, role, turn_order, total_turns, entities.len());
            SemanticUnit {
                idx,
                role,
                text,
                tokens,
                token_set,
                char_ngrams,
                entities,
                domain_prior,
            }
        })
        .collect();

    ExtractedState {
        prior_summaries,
        side_constraints,
        latest_todos,
        touched_files,
        error_trails,
        recent_tool_actions,
        units: cap_candidates(built_units),
    }
}

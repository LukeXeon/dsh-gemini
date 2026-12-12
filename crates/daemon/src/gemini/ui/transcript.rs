use super::*;

// ---------------------------------------------------------------------------
// Transcript

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CardButton {
    pub label: String,
    pub id: String,
}

#[derive(Clone, Debug)]
pub struct Card {
    pub title: String,
    /// Tool display name extracted from "Run “X”?", when it is an MCP confirmation.
    pub tool_display: Option<String>,
    pub details: String,
    pub buttons: Vec<CardButton>,
}

impl Card {
    pub fn key(&self) -> String {
        format!(
            "{}\u{1}{}\u{1}{}",
            self.title,
            self.tool_display.as_deref().unwrap_or_default(),
            self.details
        )
    }
}

#[derive(Clone, Debug, Default)]
pub struct AssistantRow {
    pub summary: Option<String>,
    pub heading: Option<String>,
    pub steps: Vec<String>,
    pub markdown: Option<String>,
    /// True when at least one part of this row was unwrapped from an explicit `~~~~dsh-md`
    /// (or ```` ```dsh-md ````) plain-text envelope, preserving full original Markdown.
    pub has_dsh_md_envelope: bool,
    /// True when `markdown` came from an authoritative full-Markdown source (e.g. Gemini's
    /// native Copy response action) and should atomically replace streamed plain text.
    pub markdown_authoritative: bool,
    pub finished: bool,
    pub card: Option<Card>,
    pub waiting_input: bool,
    pub stopped: bool,
    pub copy_btn: Option<El>,
}

#[derive(Clone, Debug)]
pub enum Row {
    User(String),
    Assistant(AssistantRow),
    /// Gemini's usage-limit banner (shown in the footer row after the last message) or the error
    /// it shows instead of an answer when the limit refuses a turn.
    UsageLimit,
}

fn hosting_children(row: &Tree) -> Vec<&Tree> {
    // AXRow > AXCell > AXGroup(HostingView) > children
    let mut cur = row;
    for _ in 0..3 {
        if cur.kids.len() == 1
            && (cur.node.role == "AXRow"
                || cur.node.role == "AXCell"
                || cur.node.subrole == "AXHostingView"
                || cur.node.role == "AXGroup")
        {
            let k = &cur.kids[0];
            if k.node.role == "AXCell" || k.node.subrole == "AXHostingView" {
                cur = k;
                continue;
            }
        }
        break;
    }
    if cur.node.role == "AXCell" && cur.kids.len() == 1 {
        cur = &cur.kids[0];
    }
    cur.kids.iter().collect()
}

fn is_action_bar(t: &Tree) -> bool {
    t.kids
        .iter()
        .any(|k| k.node.role == "AXButton" && k.node.id.starts_with("thumb-"))
}

fn find_action_bar_copy_button(sel: &Selectors, bar: &Tree) -> Option<El> {
    bar.find(&|n| {
        if n.role != "AXButton" && n.role != "AXMenuButton" {
            return false;
        }
        if n.id.starts_with("thumb-")
            || n.id.starts_with("regenerate")
            || n.id.starts_with("more-actions")
        {
            return false;
        }
        let id_lower = n.id.to_ascii_lowercase();
        if id_lower.contains("copy") {
            return true;
        }
        let desc = n.desc.trim();
        let title = n.title.trim();
        let help = n.help.trim();
        sel.response_copy_labels.iter().any(|l| {
            (!desc.is_empty() && desc == l)
                || (!title.is_empty() && title == l)
                || (!help.is_empty() && help == l)
        })
    })
    .map(|t| t.el.clone())
}

fn is_ax_internal_placeholder(value: &str) -> bool {
    let t = value.trim();
    if t.eq_ignore_ascii_case("[object object]") || t.eq_ignore_ascii_case("[placeholder]") {
        return true;
    }
    if let Some(inner) = t.strip_prefix("[AX").and_then(|s| s.strip_suffix(']')) {
        return !inner.is_empty()
            && inner
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    }
    false
}

fn parse_fence_line(line: &str) -> Option<(char, usize, &str)> {
    let trimmed = line.trim_start();
    let ch = trimmed.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let len = trimmed.bytes().take_while(|&b| b == ch as u8).count();
    if len < 3 {
        return None;
    }
    Some((ch, len, trimmed[len..].trim()))
}

fn is_partial_closing_fence(line: &str) -> bool {
    let t = line.trim();
    !t.is_empty() && (t.bytes().all(|b| b == b'~') || t.bytes().all(|b| b == b'`'))
}

fn is_partial_opening_dsh_md_fence(line: &str) -> bool {
    let t = line.trim_start();
    let Some(ch) = t.chars().next() else {
        return false;
    };
    if ch != '~' && ch != '`' {
        return false;
    }
    let len = t.bytes().take_while(|&b| b == ch as u8).count();
    let rest = t[len..].trim();
    if rest.is_empty() {
        return true;
    }
    let lower = rest.to_ascii_lowercase();
    len >= 3 && "dsh-md".starts_with(&lower)
}

/// Unwraps the outer `~~~~dsh-md` (or Gemini-normalized ```` ```dsh-md ````) plain-text Markdown
/// envelope while preserving nested code fences verbatim and suppressing streaming tail flicker.
/// Falls back transparently to returning `raw` unchanged when no `dsh-md` envelope is present.
pub fn unwrap_dsh_markdown_envelope(raw: &str, finished: bool) -> String {
    unwrap_dsh_markdown_envelope_checked(raw, finished).0
}

/// Matches a complete Gemini grounding Markdown link at `bytes[pos..]`:
/// `[span_<1..5 digits>](start_span)` / `[span_<1..5 digits>](end_span)`
/// (or orphaned `[](start_span)` / `[](end_span)`), returning its end byte offset.
fn match_grounding_span_link(bytes: &[u8], pos: usize) -> Option<usize> {
    if bytes.get(pos) != Some(&b'[') {
        return None;
    }
    let mut j = pos + 1;
    if bytes.get(j..j + 5) == Some(b"span_") {
        j += 5;
        let d_start = j;
        while j < bytes.len() && bytes[j].is_ascii_digit() && j - d_start < 5 {
            j += 1;
        }
        if j == d_start || (j < bytes.len() && bytes[j].is_ascii_digit()) {
            return None;
        }
    }
    if bytes.get(j) != Some(&b']') {
        return None;
    }
    j += 1;
    if bytes.get(j..j + 12) == Some(b"(start_span)") {
        Some(j + 12)
    } else if bytes.get(j..j + 10) == Some(b"(end_span)") {
        Some(j + 10)
    } else {
        None
    }
}

/// True when `tail` (starting with `[`) is an incomplete prefix of
/// `[span_<digits>](start_span)` or `[span_<digits>](end_span)`.
fn is_partial_grounding_span_link_tail(tail: &[u8]) -> bool {
    if tail.len() < 2 || tail[0] != b'[' {
        return false;
    }
    let rest = &tail[1..];
    if rest.len() < 5 {
        return b"span_".starts_with(rest);
    }
    if !rest.starts_with(b"span_") {
        return false;
    }
    let mut j = 5;
    let d_start = j;
    while j < rest.len() && rest[j].is_ascii_digit() && j - d_start < 5 {
        j += 1;
    }
    if j == rest.len() {
        return true;
    }
    if j == d_start || rest[j] != b']' {
        return false;
    }
    j += 1;
    if j == rest.len() {
        return true;
    }
    let after = &rest[j..];
    b"(start_span)".starts_with(after) || b"(end_span)".starts_with(after)
}

/// Strips Gemini web-search grounding Markdown link markers (`[span_N](start_span)` /
/// `[span_N](end_span)`) while preserving fenced code blocks and inline code spans.
/// When `finished == false`, also suppresses an incomplete trailing marker fragment.
pub fn strip_gemini_grounding_span_links(text: &str, finished: bool) -> String {
    if !text.contains("span_") && !text.contains("_span)") && (finished || !text.contains('[')) {
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    let mut line_start = true;
    let mut fence: Option<(u8, usize)> = None;
    let mut inline_ticks: usize = 0;

    while i < bytes.len() {
        if line_start && inline_ticks == 0 {
            let mut k = i;
            let mut spaces = 0usize;
            while k < bytes.len() && bytes[k] == b' ' && spaces < 3 {
                k += 1;
                spaces += 1;
            }
            if k < bytes.len() && (bytes[k] == b'`' || bytes[k] == b'~') {
                let ch = bytes[k];
                let mut end_run = k;
                while end_run < bytes.len() && bytes[end_run] == ch {
                    end_run += 1;
                }
                let run_len = end_run - k;
                if run_len >= 3 {
                    let mut nl = end_run;
                    while nl < bytes.len() && bytes[nl] != b'\n' {
                        nl += 1;
                    }
                    let rest = &text[end_run..nl];
                    if let Some((f_ch, f_len)) = fence {
                        if ch == f_ch && run_len >= f_len && rest.trim().is_empty() {
                            fence = None;
                        }
                    } else if !(ch == b'`' && rest.contains('`')) {
                        fence = Some((ch, run_len));
                    }
                    let next = if nl < bytes.len() { nl + 1 } else { nl };
                    out.push_str(&text[i..next]);
                    i = next;
                    line_start = true;
                    continue;
                }
            }
        }

        if fence.is_some() {
            let mut nl = i;
            while nl < bytes.len() && bytes[nl] != b'\n' {
                nl += 1;
            }
            let next = if nl < bytes.len() { nl + 1 } else { nl };
            out.push_str(&text[i..next]);
            i = next;
            line_start = true;
            continue;
        }

        if bytes[i] == b'`' {
            let mut end_run = i;
            while end_run < bytes.len() && bytes[end_run] == b'`' {
                end_run += 1;
            }
            let run_len = end_run - i;
            if inline_ticks == 0 {
                inline_ticks = run_len;
            } else if run_len == inline_ticks {
                inline_ticks = 0;
            }
            out.push_str(&text[i..end_run]);
            i = end_run;
            line_start = false;
            continue;
        }

        if inline_ticks == 0 && bytes[i] == b'[' {
            if let Some(end) = match_grounding_span_link(bytes, i) {
                i = end;
                continue;
            }
            if !finished && is_partial_grounding_span_link_tail(&bytes[i..]) {
                break;
            }
        }

        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        line_start = ch == '\n';
        if ch == '\n' {
            inline_ticks = 0;
        }
        i += ch.len_utf8();
    }
    out
}

/// Strips Gemini.app's leaked internal grounding citation markers (`[span_N](start_span)`,
/// `[span_N](end_span)`, and bare AX `span_0`, `span_1`, ...) while leaving legitimate code
/// identifiers untouched.
pub fn strip_gemini_ax_span_markers(text: &str, finished: bool) -> String {
    let pre = strip_gemini_grounding_span_links(text, finished);
    let text = pre.as_str();
    if !text.contains("span_") {
        return pre;
    }
    let bytes = text.as_bytes();
    let mut spans: Vec<(usize, usize, u32)> = Vec::new();
    let mut i = 0usize;
    while i + 5 < bytes.len() {
        if &bytes[i..i + 5] == b"span_" {
            let prev_blocks_match = i > 0 && {
                let prev = bytes[i - 1];
                prev.is_ascii_alphabetic() || prev == b'_'
            };
            if !prev_blocks_match {
                let mut j = i + 5;
                while j < bytes.len() && bytes[j].is_ascii_digit() && j - (i + 5) < 5 {
                    j += 1;
                }
                let digits_len = j - (i + 5);
                let more_digits = j < bytes.len() && bytes[j].is_ascii_digit();
                if digits_len > 0 && !more_digits {
                    if let Ok(id) = text[i + 5..j].parse::<u32>() {
                        spans.push((i, j, id));
                        i = j;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    if spans.is_empty() {
        return text.to_string();
    }

    let mut counts: std::collections::HashMap<u32, usize> = std::collections::HashMap::new();
    for &(_, _, id) in &spans {
        *counts.entry(id).or_insert(0) += 1;
    }
    let has_any_paired = counts.values().any(|&c| c >= 2);

    let mut remove_ranges: Vec<(usize, usize)> = Vec::new();
    for (idx, &(start, end, id)) in spans.iter().enumerate() {
        let paired = counts.get(&id).copied().unwrap_or(0) >= 2;
        let chained = (idx > 0 && spans[idx - 1].1 == start)
            || (idx + 1 < spans.len() && spans[idx + 1].0 == end);
        let streaming_candidate = !finished
            && (has_any_paired
                || chained
                || ((start == 0 || bytes[start - 1] == b'\n')
                    && end < bytes.len()
                    && !bytes[end].is_ascii_whitespace()));
        if paired || streaming_candidate {
            remove_ranges.push((start, end));
        }
    }
    if remove_ranges.is_empty() {
        return text.to_string();
    }

    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    for (start, end) in remove_ranges {
        if start >= cursor {
            out.push_str(&text[cursor..start]);
            cursor = end;
        }
    }
    out.push_str(&text[cursor..]);
    out
}

pub fn unwrap_dsh_markdown_envelope_checked(raw: &str, finished: bool) -> (String, bool) {
    let lines: Vec<&str> = raw.lines().collect();
    let Some(first_idx) = lines.iter().position(|l| !l.trim().is_empty()) else {
        return (raw.to_string(), false);
    };
    let is_streaming_first_line = !finished && first_idx + 1 == lines.len() && !raw.ends_with('\n');
    let Some((outer_ch, outer_len, info)) = parse_fence_line(lines[first_idx]) else {
        if is_streaming_first_line && is_partial_opening_dsh_md_fence(lines[first_idx]) {
            return (String::new(), true);
        }
        return (raw.to_string(), false);
    };
    if !info.eq_ignore_ascii_case("dsh-md") {
        if is_streaming_first_line && is_partial_opening_dsh_md_fence(lines[first_idx]) {
            return (String::new(), true);
        }
        return (raw.to_string(), false);
    }

    let body = &lines[first_idx + 1..];
    let last_non_empty = body.iter().rposition(|l| !l.trim().is_empty());
    let mut out: Vec<&str> = Vec::with_capacity(body.len());
    let mut nested_fence: Option<(char, usize)> = None;

    for (i, &line) in body.iter().enumerate() {
        let is_last_non_empty = last_non_empty == Some(i);
        if let Some((n_ch, n_len)) = nested_fence {
            out.push(line);
            if let Some((ch, len, rest)) = parse_fence_line(line) {
                if ch == n_ch && len >= n_len && rest.is_empty() {
                    nested_fence = None;
                }
            }
            continue;
        }
        if let Some((ch, len, rest)) = parse_fence_line(line) {
            if rest.is_empty()
                && (is_last_non_empty || (outer_ch == '~' && ch == '~' && len >= outer_len))
            {
                break;
            }
            nested_fence = Some((ch, len));
            out.push(line);
            continue;
        }
        if !finished && i + 1 == body.len() && is_partial_closing_fence(line) {
            break;
        }
        out.push(line);
    }

    while out.last().is_some_and(|l| l.trim().is_empty()) {
        out.pop();
    }
    (out.join("\n"), true)
}
fn tool_question(sel: &Selectors, node: &Node) -> Option<String> {
    if !matches!(
        node.role.as_str(),
        "AXButton" | "AXDisclosureTriangle" | "AXHeading"
    ) {
        return None;
    }
    [node.desc.trim(), node.title.trim(), node.value.trim()]
        .into_iter()
        .filter(|v| !v.is_empty())
        .find_map(|label| {
            sel.run_tool_title
                .iter()
                .find_map(|r| r.captures(label))
                .map(|c| {
                    c[1].trim_matches(|ch| matches!(ch, '“' | '”' | '"' | '\'' | '「' | '」'))
                        .trim()
                        .to_string()
                })
        })
}

pub fn parse_card(sel: &Selectors, group: &Tree) -> Option<Card> {
    let buttons: Vec<CardButton> = group
        .all(&|n| {
            n.role == "AXButton"
                && n.id.starts_with(ids::CARD_BUTTON_PREFIX)
                && !n.id.starts_with("tab_stop_item_row")
        })
        .into_iter()
        .map(|b| CardButton {
            label: if !b.node.title.trim().is_empty() {
                b.node.title.trim().to_string()
            } else if !b.node.desc.trim().is_empty() {
                b.node.desc.trim().to_string()
            } else {
                b.node
                    .id
                    .trim_start_matches(ids::CARD_BUTTON_PREFIX)
                    .to_string()
            },
            id: b.node.id.clone(),
        })
        .collect();
    if buttons.is_empty() {
        return None;
    }
    // Gemini 1.153 puts the connector in a heading and its action in
    // a separate disclosure button. The first text is the argument list
    // when expanded, or the permissions footer when collapsed.
    let title = group
        .find(&|n| n.role == "AXHeading")
        .and_then(|h| {
            [&h.node.desc, &h.node.title, &h.node.value]
                .into_iter()
                .find(|s| !s.is_empty())
        })
        .unwrap_or(&group.node.desc)
        .trim()
        .to_string();
    let tool_display = group
        .all(&|n| {
            matches!(
                n.role.as_str(),
                "AXButton" | "AXDisclosureTriangle" | "AXHeading"
            )
        })
        .into_iter()
        .find_map(|t| tool_question(sel, &t.node));
    let details = group
        .all(&|n| n.role == "AXStaticText")
        .into_iter()
        .map(|t| t.node.value.trim())
        .filter(|s| !s.is_empty() && *s != title && !sel.details_labels.iter().any(|l| l == s))
        .collect::<Vec<_>>()
        .join("\n");
    Some(Card {
        title,
        tool_display,
        details,
        buttons,
    })
}

fn parse_assistant(sel: &Selectors, kids: &[&Tree]) -> AssistantRow {
    let mut a = AssistantRow::default();
    let mut md_parts: Vec<(String, bool)> = Vec::new();
    for k in kids {
        let n = &k.node;
        if n.role == "AXButton" && sel.collapsed_values.contains(&n.value) {
            a.summary = Some(n.desc.clone());
            continue;
        }
        if n.role == "AXHeading" {
            a.heading = Some(n.desc.clone());
            continue;
        }
        // Answers that are mostly a code block are exposed as a button carrying the markdown.
        if n.role == "AXButton" && n.id.starts_with("code-widget") && !n.desc.is_empty() {
            md_parts.push((n.desc.clone(), true));
            continue;
        }
        // The action bar (feedback buttons) only appears once the answer is complete. Tables and
        // code blocks inside the answer have their own copy buttons, so don't key on those.
        if n.desc.is_empty() && is_action_bar(k) {
            a.finished = true;
            a.copy_btn = find_action_bar_copy_button(sel, k);
            continue;
        }
        if let Some(card) = parse_card(sel, k) {
            a.card = Some(card);
            continue;
        }
        if n.role == "AXStaticText" {
            if n.value == sel.waiting_input {
                a.waiting_input = true;
                continue;
            }
            if n.value == sel.stopped || n.desc == sel.stopped {
                a.stopped = true;
                continue;
            }
            if !n.desc.is_empty() {
                md_parts.push((n.desc.clone(), false));
            } else if !n.value.is_empty()
                && !is_ax_internal_placeholder(&n.value)
                && !sel.disclaimers.contains(&n.value)
            {
                // Plain answer text without a markdown description.
                md_parts.push((n.value.clone(), false));
            }
            continue;
        }
        if n.role == "AXGroup" {
            if !n.desc.is_empty() && !sel.disclaimers.contains(&n.desc) {
                md_parts.push((n.desc.clone(), false));
                continue;
            }
            // Progress steps live in nested groups without descriptions.
            for st in k.all(&|n| n.role == "AXStaticText" && !n.value.is_empty()) {
                let v = st.node.value.trim();
                if v == sel.waiting_input {
                    a.waiting_input = true;
                } else if !v.is_empty() && !a.steps.iter().any(|s| s == v) {
                    a.steps.push(v.to_string());
                }
            }
        }
    }
    let part_count = md_parts.len();
    if part_count > 0 {
        let unwrapped: Vec<String> = md_parts
            .into_iter()
            .enumerate()
            .filter_map(|(idx, (part, is_code_widget))| {
                let part_finished = a.finished || idx + 1 < part_count;
                let (mut text, had_envelope) =
                    unwrap_dsh_markdown_envelope_checked(&part, part_finished);
                text = strip_gemini_grounding_span_links(&text, part_finished);
                if had_envelope {
                    a.has_dsh_md_envelope = true;
                } else if !is_code_widget {
                    text = strip_gemini_ax_span_markers(&text, part_finished);
                }
                if text.is_empty() {
                    None
                } else {
                    Some(text)
                }
            })
            .collect();
        if !unwrapped.is_empty() {
            a.markdown = Some(unwrapped.join("\n\n"));
        }
    }
    a
}

/// Aggregate consecutive `AssistantRow`s belonging to the same user turn into a single unified
/// snapshot so status-header rows never shadow subsequent answer prose, confirmation cards, or
/// action-bar completion markers.
pub fn merge_assistant_rows<'a>(
    rows: impl IntoIterator<Item = &'a AssistantRow>,
) -> Option<AssistantRow> {
    let mut merged: Option<AssistantRow> = None;
    let mut md_parts: Vec<&str> = Vec::new();
    for r in rows {
        let dst = merged.get_or_insert_with(AssistantRow::default);
        if let Some(ref s) = r.summary {
            if !s.trim().is_empty() {
                dst.summary = Some(s.clone());
            }
        }
        if let Some(ref h) = r.heading {
            if !h.trim().is_empty() {
                dst.heading = Some(h.clone());
            }
        }
        for step in &r.steps {
            if !dst.steps.contains(step) {
                dst.steps.push(step.clone());
            }
        }
        if let Some(ref md) = r.markdown {
            if !md.is_empty() {
                md_parts.push(md.as_str());
            }
        }
        dst.has_dsh_md_envelope |= r.has_dsh_md_envelope;
        dst.markdown_authoritative |= r.markdown_authoritative;
        dst.finished |= r.finished;
        dst.waiting_input |= r.waiting_input;
        dst.stopped |= r.stopped;
        if let Some(ref c) = r.card {
            dst.card = Some(c.clone());
        }
        if let Some(ref btn) = r.copy_btn {
            dst.copy_btn = Some(btn.clone());
        }
    }
    if let Some(ref mut dst) = merged {
        dst.markdown = if md_parts.is_empty() {
            None
        } else {
            Some(md_parts.join("\n\n"))
        };
    }
    merged
}

/// True only when a live `ChatPane` proves Gemini accepted the submitted composer message.
/// Never accepts `has_input == false` (`p.input.is_none()`), preventing transient empty AX trees
/// from triggering false-positive submission before the composer actually clears.
pub fn is_composer_submission_accepted(
    has_input: bool,
    input_value: &str,
    has_stop: bool,
    was_zero_state: bool,
    has_mode_task: bool,
) -> bool {
    has_stop
        || (was_zero_state && has_input && !has_mode_task)
        || (has_input && input_value.trim().is_empty())
}

/// The banner title is a standalone text equal to `quota_exhausted`; the refusal error starts with
/// `usage_limit_notice` and is short. Answers that merely start with the same words don't match.
fn is_usage_limit_row(sel: &Selectors, kids: &[&Tree]) -> bool {
    kids.iter().any(|k| {
        let n = &k.node;
        let text = if n.value.is_empty() {
            n.desc.trim()
        } else {
            n.value.trim()
        };
        n.role == "AXStaticText"
            && (sel.quota_exhausted.iter().any(|q| text == q.as_str())
                || (text.chars().count() <= 120
                    && sel
                        .usage_limit_notice
                        .iter()
                        .any(|q| text.starts_with(q.as_str()))))
    })
}

/// Classify transcript rows. `rows` are the AXRow trees of the transcript table.
pub fn parse_rows(sel: &Selectors, rows: &[Tree]) -> Vec<Row> {
    let mut out: Vec<Row> = Vec::new();
    for row in rows {
        let kids = hosting_children(row);
        if kids.is_empty() {
            continue;
        }
        // Disclaimer / footer rows.
        if kids.len() == 1
            && kids[0].node.role == "AXGroup"
            && sel.disclaimers.iter().any(|d| *d == kids[0].node.desc)
        {
            continue;
        }
        if is_usage_limit_row(sel, &kids) {
            out.push(Row::UsageLimit);
            continue;
        }
        let lone_heading = kids.len() == 1 && kids[0].node.role == "AXHeading";
        let is_user = if lone_heading {
            let d = &kids[0].node.desc;
            let trimmed = d.trim_start();
            if trimmed.starts_with("<dsh-turn ") || kids[0].node.id.starts_with("userMessage") {
                true
            } else if sel.processing_headers.iter().any(|h| h == d) {
                false
            } else {
                // Only treat an unmarked lone heading as a user row when it is the first row.
                // After an existing User, Assistant, or UsageLimit row, a lone heading without
                // a `<dsh-turn ` or `userMessage` marker is an assistant status/section heading.
                out.is_empty()
            }
        } else {
            false
        };
        if is_user {
            out.push(Row::User(kids[0].node.desc.clone()));
        } else {
            out.push(Row::Assistant(parse_assistant(sel, &kids)));
        }
    }
    out
}

/// Elements of the main chat pane that the driver interacts with.
pub struct ChatPane {
    pub input: Option<El>,
    pub input_value: String,
    pub send: Option<(El, bool)>,
    pub stop: Option<El>,
    pub mode_task: Option<(El, bool)>,
    pub mode_ask: Option<(El, bool)>,
    pub model: Option<(El, String)>,
    pub transcript_table: Option<El>,
    pub usage_settings_btn: Option<El>,
    pub account_tier: Option<String>,
    pub login_needed: bool,
    pub quota_exhausted: bool,
    pub upgrade_banner: bool,
    pub quota_low: bool,
    pub code_mode_on: bool,
    pub temporary_chat: bool,
    pub exit_temporary_chat_btn: Option<El>,
    pub composer_attachments: usize,
}

/// Walk a (pruned) window tree and collect the chat pane controls.
pub fn parse_pane(sel: &Selectors, window: &Tree) -> ChatPane {
    let mut p = ChatPane {
        input: None,
        input_value: String::new(),
        send: None,
        stop: None,
        mode_task: None,
        mode_ask: None,
        model: None,
        transcript_table: None,
        usage_settings_btn: None,
        account_tier: None,
        login_needed: false,
        quota_exhausted: false,
        upgrade_banner: false,
        quota_low: false,
        code_mode_on: false,
        temporary_chat: false,
        exit_temporary_chat_btn: None,
        composer_attachments: 0,
    };
    let mut remove_attachments = 0usize;
    let mut preview_attachments = 0usize;
    window.walk(
        &mut |t, _| {
            let n = &t.node;
            match n.id.as_str() {
                ids::SEND => p.send = Some((t.el.clone(), n.enabled)),
                ids::STOP => p.stop = Some(t.el.clone()),
                ids::MODE_TASK => p.mode_task = Some((t.el.clone(), n.selected)),
                ids::MODE_ASK => p.mode_ask = Some((t.el.clone(), n.selected)),
                ids::MODEL_SELECTOR => {
                    if let Some(m) = sel.model_name(&n.desc) {
                        p.model = Some((t.el.clone(), m));
                    }
                }
                ids::CODE_MODE => p.code_mode_on = n.selected || n.value == "1",
                _ => {}
            }
            if p.usage_settings_btn.is_none()
                && n.role == "AXButton"
                && !n.help.is_empty()
                && n.help == sel.upgrade_usage_settings_help
            {
                p.usage_settings_btn = Some(t.el.clone());
            }
            if p.account_tier.is_none() && (n.role == "AXStaticText" || n.role == "AXButton") {
                for cand in [n.value.trim(), n.title.trim(), n.desc.trim()] {
                    if !cand.is_empty() && sel.tier_labels.iter().any(|lbl| lbl == cand) {
                        p.account_tier = Some(cand.to_string());
                        break;
                    }
                }
            }
            if p.input.is_none() && sel.is_input(n) {
                p.input = Some(t.el.clone());
                p.input_value = n.value.clone();
            }
            if sel.is_composer_attachment_remove(n) {
                remove_attachments += 1;
            }
            if sel.is_composer_attachment_preview(n) {
                preview_attachments += 1;
            }
            if p.transcript_table.is_none()
                && n.role == "AXTable"
                && t.el
                    .els_attr("AXColumns")
                    .into_iter()
                    .any(|col| col.str_attr("AXIdentifier").as_deref() == Some(ids::CONTENT_COLUMN))
            {
                p.transcript_table = Some(t.el.clone());
            }
            if n.role == "AXColumn" && n.id == ids::CONTENT_COLUMN {
                // The table is the column's parent.
                update_transcript_table_from_parent(&mut p.transcript_table, t.el.parent());
            }
            if n.role == "AXButton" {
                if sel
                    .temporary_chat_exit_labels
                    .iter()
                    .any(|l| n.desc == *l || n.title == *l || n.help == *l)
                {
                    p.temporary_chat = true;
                    p.exit_temporary_chat_btn = Some(t.el.clone());
                } else if (n.selected || n.value == "1")
                    && sel
                        .temporary_chat_toggle_labels
                        .iter()
                        .any(|l| n.desc == *l || n.title == *l || n.help == *l)
                {
                    p.temporary_chat = true;
                    if p.exit_temporary_chat_btn.is_none() {
                        p.exit_temporary_chat_btn = Some(t.el.clone());
                    }
                }
            }
            if (n.role == "AXStaticText" || n.role == "AXHeading")
                && sel
                    .temporary_chat_zero_titles
                    .iter()
                    .any(|l| n.value.trim() == l || n.desc.trim() == l || n.title.trim() == l)
            {
                p.temporary_chat = true;
            }
            if n.role == "AXButton" && (n.desc == sel.login_button || n.title == sel.login_button) {
                p.login_needed = true;
            }
            if !sel.is_input(n) {
                let text = if n.value.is_empty() {
                    &n.desc
                } else {
                    &n.value
                };
                if !text.is_empty() {
                    if sel
                        .quota_exhausted
                        .iter()
                        .any(|q| text.starts_with(q.as_str()))
                    {
                        p.quota_exhausted = true;
                    }
                    if sel
                        .upgrade_banner
                        .iter()
                        .any(|q| text.starts_with(q.as_str()))
                    {
                        p.upgrade_banner = true;
                    }
                    if sel.quota_low.iter().any(|q| text.starts_with(q.as_str())) {
                        p.quota_low = true;
                    }
                }
            }
        },
        0,
    );
    p.composer_attachments = remove_attachments.max(preview_attachments);
    p
}

pub(super) fn update_transcript_table_from_parent(slot: &mut Option<El>, parent: Option<El>) {
    if let Some(parent) = parent {
        *slot = Some(parent);
    }
}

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
        format!("{}\u{1}{}", self.title, self.details)
    }
}

#[derive(Clone, Debug, Default)]
pub struct AssistantRow {
    pub summary: Option<String>,
    pub heading: Option<String>,
    pub steps: Vec<String>,
    pub markdown: Option<String>,
    pub finished: bool,
    pub card: Option<Card>,
    pub waiting_input: bool,
    pub stopped: bool,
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
    let lines: Vec<&str> = raw.lines().collect();
    let Some(first_idx) = lines.iter().position(|l| !l.trim().is_empty()) else {
        return raw.to_string();
    };
    let is_streaming_first_line = !finished && first_idx + 1 == lines.len() && !raw.ends_with('\n');
    let Some((outer_ch, outer_len, info)) = parse_fence_line(lines[first_idx]) else {
        if is_streaming_first_line && is_partial_opening_dsh_md_fence(lines[first_idx]) {
            return String::new();
        }
        return raw.to_string();
    };
    if !info.eq_ignore_ascii_case("dsh-md") {
        if is_streaming_first_line && is_partial_opening_dsh_md_fence(lines[first_idx]) {
            return String::new();
        }
        return raw.to_string();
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
    out.join("\n")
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
    let title = group
        .find(&|n| n.role == "AXHeading")
        .map(|h| h.node.desc.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| group.node.desc.clone());
    let texts: Vec<String> = group
        .all(&|n| n.role == "AXStaticText" && !n.value.is_empty())
        .into_iter()
        .map(|t| t.node.value.clone())
        .collect();
    let details = match texts
        .iter()
        .position(|t| sel.details_labels.iter().any(|l| l == t))
    {
        Some(i) => texts[i + 1..].join("\n"),
        None => texts.iter().skip(1).cloned().collect::<Vec<_>>().join("\n"),
    };
    let tool_display = sel
        .run_tool_title
        .iter()
        .find_map(|r| r.captures(&title))
        .map(|c| {
            c[1].trim_matches(|ch| ch == '“' || ch == '”' || ch == '"')
                .to_string()
        });
    Some(Card {
        title,
        tool_display,
        details,
        buttons,
    })
}

fn parse_assistant(sel: &Selectors, kids: &[&Tree]) -> AssistantRow {
    let mut a = AssistantRow::default();
    let mut md_parts: Vec<String> = Vec::new();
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
            md_parts.push(n.desc.clone());
            continue;
        }
        // The action bar (feedback buttons) only appears once the answer is complete. Tables and
        // code blocks inside the answer have their own copy buttons, so don't key on those.
        if n.desc.is_empty() && is_action_bar(k) {
            a.finished = true;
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
                md_parts.push(n.desc.clone());
            } else if !n.value.is_empty()
                && !is_ax_internal_placeholder(&n.value)
                && !sel.disclaimers.contains(&n.value)
            {
                // Plain answer text without a markdown description.
                md_parts.push(n.value.clone());
            }
            continue;
        }
        if n.role == "AXGroup" {
            if !n.desc.is_empty() && !sel.disclaimers.contains(&n.desc) {
                md_parts.push(n.desc.clone());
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
            .filter_map(|(idx, part)| {
                let part_finished = a.finished || idx + 1 < part_count;
                let text = unwrap_dsh_markdown_envelope(&part, part_finished);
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
        dst.finished |= r.finished;
        dst.waiting_input |= r.waiting_input;
        dst.stopped |= r.stopped;
        if let Some(ref c) = r.card {
            dst.card = Some(c.clone());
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

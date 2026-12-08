//! Reading Gemini's UI: selectors built from localized strings, and parsers that turn AX
//! trees into sidebar entries, transcript rows and confirmation cards.

use regex::Regex;

use super::ax::{El, Node, Tree};
use super::strings::GeminiStrings;

pub mod ids {
    pub const MODE_TOGGLE: &str = "chat-input-mode-toggle";
    pub const MODE_ASK: &str = "chat-input-mode-ask";
    pub const MODE_TASK: &str = "chat-input-mode-assign";
    pub const MODEL_SELECTOR: &str = "tab_stop_model_selector";
    pub const SEND: &str = "send_button";
    pub const STOP: &str = "stop_button";
    pub const CONTENT_COLUMN: &str = "content";
    pub const SIDEBAR_ROW_PREFIX: &str = "sidebar.conversation.";
    pub const CODE_MODE: &str = "codeModeSwitcherButton";
    pub const CARD_BUTTON_PREFIX: &str = "tab_stop_";
    pub const SHEET_CONFIRM: &str = "action-button-1";
}

pub struct Selectors {
    pub strings: GeminiStrings,
    pub new_chat: Vec<String>,
    pub menu_new_chat: String,
    pub menu_next_model: String,
    pub input_help: Vec<String>,
    pub collapsed_values: Vec<String>,
    pub processing_headers: Vec<String>,
    pub waiting_input: String,
    pub stopped: String,
    pub details_labels: Vec<String>,
    pub disclaimers: Vec<String>,
    pub quota_exhausted: Vec<String>,
    pub quota_low: Vec<String>,
    pub login_button: String,
    pub badge_in_progress: String,
    pub badge_needs_attention: String,
    pub badge_ready: String,
    pub menu_delete: String,
    /// "Run “X”?" in the UI language plus English; Gemini renders MCP confirmations in either.
    pub run_tool_title: Vec<Regex>,
    pub model_choose: Regex,
    pub sidebar_badge: Regex,
}

impl Selectors {
    pub fn new(s: GeminiStrings) -> Selectors {
        let t = |k: &str, f: &str| s.t(k, f);
        let all = |pairs: &[(&str, &str)]| -> Vec<String> {
            let mut v: Vec<String> = pairs.iter().map(|(k, f)| s.t(k, f)).collect();
            v.sort();
            v.dedup();
            v
        };
        Selectors {
            new_chat: all(&[
                ("SIDEBAR_NEW_CHAT_TITLE", "New chat"),
                ("TOOLTIP_NEW_CHAT", "New chat"),
                ("ACTIONS_BAR_NEW_CHAT", "New chat"),
            ]),
            menu_new_chat: t("MENU_NEW_CHAT", "New Chat"),
            menu_next_model: t("MENU_NEXT_MODEL", "Next Model"),
            input_help: all(&[
                ("CHAT_INPUT_HELP", "Enter your prompt for Gemini"),
                ("CHAT_INPUT_HELP_WITH_MENTIONS", "Enter your prompt for Gemini"),
                ("CHAT_INPUT_HELP_WITH_INPUT_REDESIGN_MENTIONS", "Enter your prompt for Gemini"),
            ]),
            collapsed_values: all(&[
                ("THINKING_BUBBLE_COLLAPSED", "Collapsed"),
                ("THINKING_BUBBLE_EXPANDED", "Expanded"),
                ("REMY_PROGRESS_HEADER_COLLAPSED", "Collapsed"),
                ("REMY_PROGRESS_HEADER_EXPANDED", "Expanded"),
            ]),
            processing_headers: all(&[
                ("PROCESSING_TIMELINE_THINKING_HEADER", "Thinking"),
                ("PROCESSING_TIMELINE_AGENT_THINKING_BASE_V2", "Thinking"),
                ("REMY_PROGRESS_HEADER_TITLE", "Thinking"),
                ("REMY_PROGRESS_HEADER_NEEDS_INPUT", "Needs input"),
                ("TASK_PANE_NEEDS_INPUT", "Needs input"),
                ("AGENT_DYNAMIC_ISLAND_THINKING_IT_THROUGH", "Thinking"),
            ]),
            waiting_input: t("PROCESSING_TIMELINE_WAITING_FOR_INPUT_INLINE", "Waiting for input"),
            stopped: t("CHAT_BUBBLE_STOPPED_RESPONSE", "You stopped this response"),
            details_labels: {
                let mut v = vec!["Details".to_string(), t("PROCESSING_TIMELINE_DETAILS_BUTTON", "Details")];
                v.dedup();
                v
            },
            disclaimers: all(&[
                ("GENERAL_DISCLAIMER_MESSAGE_VIEW_MESSAGE_O18_DEFAULT", "Gemini is AI and can make mistakes."),
                ("GENERAL_DISCLAIMER_MESSAGE_VIEW_MESSAGE_U18_DEFAULT", "Gemini is AI and can make mistakes."),
                ("FACTUALITY_DISCLAIMER_NON_EEA_O18_WITHOUT_LINK_V3", "Gemini is AI and can make mistakes."),
                ("FACTUALITY_DISCLAIMER_NON_EEA_U18_WITHOUT_LINK_V3", "Gemini is AI and can make mistakes."),
            ]),
            quota_exhausted: all(&[
                ("RemyQuotaExhaustedBannerTitle", "You've reached your current usage limit"),
                ("CHAT_FOOTER_REMY_UPGRADE_BANNER_HEADLINE", "Upgrade to assign tasks to Gemini"),
            ]),
            quota_low: all(&[("RemyLowQuotaBannerTitle", "You're running low on usage")]),
            login_button: t("LOGIN_BUTTON_TITLE", "Sign in"),
            badge_in_progress: t("SIDEBAR_TASK_BADGE_IN_PROGRESS", "In progress"),
            badge_needs_attention: t("SIDEBAR_TASK_BADGE_NEEDS_ATTENTION", "Needs attention"),
            badge_ready: t("SIDEBAR_TASK_BADGE_READY", "Ready"),
            menu_delete: t("CONVERSATION_CONTEXT_MENU_DELETE_TITLE", "Delete"),
            run_tool_title: {
                let mut v = vec![s.pattern("MCPConfirmationRunToolTitleFormat", "Run %@?")];
                for f in ["Run %@?", "Run “%@”?", "要运行“%@”吗？"] {
                    if let Ok(r) = Regex::new(&super::strings::format_to_regex(f)) {
                        v.push(r);
                    }
                }
                v
            },
            model_choose: s.pattern("MODEL_SELECTOR_CHOOSE_MODEL", "%@, Choose model"),
            sidebar_badge: s.pattern("SIDEBAR_ROW_TASK_BADGE_ACCESSIBILITY_LABEL", "%1$@, %2$@"),
            strings: s,
        }
    }

    pub fn lang(&self) -> &str {
        &self.strings.lang
    }

    pub fn is_input(&self, n: &Node) -> bool {
        n.role == "AXTextArea" && self.input_help.iter().any(|h| n.help.starts_with(h.as_str()))
    }

    pub fn model_name(&self, desc: &str) -> Option<String> {
        self.model_choose.captures(desc).map(|c| c[1].trim().to_string())
    }
}

// ---------------------------------------------------------------------------
// Sidebar

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Badge {
    InProgress,
    NeedsAttention,
    Ready,
    Other(String),
}

#[derive(Clone, Debug)]
pub struct SidebarEntry {
    pub chat_id: String,
    pub title: String,
    pub badge: Option<Badge>,
    pub badge_text: Option<String>,
    pub selected: bool,
}

pub fn parse_sidebar(sel: &Selectors, window: &Tree) -> Vec<SidebarEntry> {
    let mut out = Vec::new();
    window.walk(
        &mut |t, _| {
            let n = &t.node;
            if n.role != "AXButton" {
                return;
            }
            let Some(id) = n.id.strip_prefix(ids::SIDEBAR_ROW_PREFIX) else { return };
            let (title, badge_text) = match sel.sidebar_badge.captures(&n.desc) {
                Some(c) => (c[1].to_string(), Some(c[2].to_string())),
                None => (n.desc.clone(), None),
            };
            let badge = badge_text.as_ref().map(|b| {
                if *b == sel.badge_in_progress {
                    Badge::InProgress
                } else if *b == sel.badge_needs_attention {
                    Badge::NeedsAttention
                } else if *b == sel.badge_ready {
                    Badge::Ready
                } else {
                    Badge::Other(b.clone())
                }
            });
            out.push(SidebarEntry { chat_id: id.to_string(), title, badge, badge_text, selected: n.selected });
        },
        0,
    );
    out
}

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
}

fn hosting_children(row: &Tree) -> Vec<&Tree> {
    // AXRow > AXCell > AXGroup(HostingView) > children
    let mut cur = row;
    for _ in 0..3 {
        if cur.kids.len() == 1 && (cur.node.role == "AXRow" || cur.node.role == "AXCell" || cur.node.subrole == "AXHostingView" || cur.node.role == "AXGroup") {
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
    t.kids.iter().any(|k| k.node.role == "AXButton" && k.node.id.starts_with("thumb-"))
}

pub fn parse_card(sel: &Selectors, group: &Tree) -> Option<Card> {
    let buttons: Vec<CardButton> = group
        .all(&|n| n.role == "AXButton" && n.id.starts_with(ids::CARD_BUTTON_PREFIX) && !n.id.starts_with("tab_stop_item_row"))
        .into_iter()
        .map(|b| CardButton {
            label: b.node.id.trim_start_matches(ids::CARD_BUTTON_PREFIX).to_string(),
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
    let details = match texts.iter().position(|t| sel.details_labels.iter().any(|l| l == t)) {
        Some(i) => texts[i + 1..].join("\n"),
        None => texts.iter().skip(1).cloned().collect::<Vec<_>>().join("\n"),
    };
    let tool_display = sel
        .run_tool_title
        .iter()
        .find_map(|r| r.captures(&title))
        .map(|c| c[1].trim_matches(|ch| ch == '“' || ch == '”' || ch == '"').to_string());
    Some(Card { title, tool_display, details, buttons })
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
            } else if !n.value.is_empty() && !n.value.starts_with('[') {
                // Plain answer text without a markdown description.
                if a.steps.is_empty() || !md_parts.is_empty() {
                    md_parts.push(n.value.clone());
                }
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
    if !md_parts.is_empty() {
        a.markdown = Some(md_parts.join("\n\n"));
    }
    a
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
        if kids.len() == 1 && kids[0].node.role == "AXGroup" && sel.disclaimers.iter().any(|d| *d == kids[0].node.desc) {
            continue;
        }
        let lone_heading = kids.len() == 1 && kids[0].node.role == "AXHeading";
        let is_user = if lone_heading {
            let d = &kids[0].node.desc;
            let trimmed = d.trim_start();
            if trimmed.starts_with("[DSH ")
                || trimmed.starts_with("[GCode ")
                || kids[0].node.id.starts_with("userMessage")
            {
                true
            } else if sel.processing_headers.iter().any(|h| h == d) {
                false
            } else {
                // A lone heading right after a user row is the assistant's status line.
                !matches!(out.last(), Some(Row::User(_)))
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
    pub login_needed: bool,
    pub quota_exhausted: bool,
    pub quota_low: bool,
    pub code_mode_on: bool,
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
        login_needed: false,
        quota_exhausted: false,
        quota_low: false,
        code_mode_on: false,
    };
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
            if p.input.is_none() && sel.is_input(n) {
                p.input = Some(t.el.clone());
                p.input_value = n.value.clone();
            }
            if n.role == "AXColumn" && n.id == ids::CONTENT_COLUMN {
                // The table is the column's parent.
                p.transcript_table = t.el.parent();
            }
            if n.role == "AXButton" && (n.desc == sel.login_button || n.title == sel.login_button) {
                p.login_needed = true;
            }
            let text = if n.value.is_empty() { &n.desc } else { &n.value };
            if !text.is_empty() {
                if sel.quota_exhausted.iter().any(|q| text.starts_with(q.as_str())) {
                    p.quota_exhausted = true;
                }
                if sel.quota_low.iter().any(|q| text.starts_with(q.as_str())) {
                    p.quota_low = true;
                }
            }
        },
        0,
    );
    p
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn sel() -> Option<Selectors> {
        let app = Path::new("/Applications/Gemini.app");
        GeminiStrings::load(app, "zh_CN").map(Selectors::new)
    }

    #[test]
    fn selectors_resolve() {
        let Some(s) = sel() else { return };
        assert!(s.new_chat.iter().any(|t| t == "发起新对话"));
        assert_eq!(s.menu_next_model, "下一个模型");
        assert_eq!(s.model_name("Neon，选择模型").as_deref(), Some("Neon"));
        let grab = |t: &str| s.run_tool_title.iter().find_map(|r| r.captures(t)).map(|c| c[1].to_string());
        assert_eq!(grab("要运行“Edit”吗？").as_deref(), Some("Edit"));
        assert_eq!(grab("Run edit?").as_deref(), Some("edit"));
        assert!(s.processing_headers.iter().any(|h| h == "正在深入思考"));
        assert_eq!(s.badge_needs_attention, "需要注意");
        assert_eq!(s.waiting_input, "正在等待输入");
    }
}

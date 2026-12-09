//! Reading Gemini's UI: selectors built from localized strings, and parsers that turn AX
//! trees into sidebar entries, transcript rows, confirmation cards, and usage limit snapshots.

use regex::Regex;

use crate::types::{now_ms, QuotaDetails, QuotaPool, QuotaPoolKind};

use super::ax::{El, Node, Tree};
use super::strings::GeminiStrings;

pub mod ids {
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

    // Settings & Usage Limits identifiers
    pub const SETTINGS_SIDEBAR_LIST: &str = "tab_stop_settings_sidebar_list";
    pub const SETTINGS_SEARCH_FIELD: &str = "settings_search_field";
    pub const USAGE_LIMITS_NAV: &str = "usageLimitsNavigation";
    pub const USAGE_LIMITS_INFO: &str = "usage_limits_info_popover";
    pub const USAGE_LIMITS_LEARN_MORE: &str = "usage_limits_learn_more";
    pub const SMART_MODEL_TOGGLE: &str = "smart_model_selection_toggle";
    pub const SMART_MODEL_LEARN_MORE: &str = "usage_limits_smart_model_learn_more";
}

pub struct Selectors {
    pub strings: GeminiStrings,
    pub new_chat: Vec<String>,
    pub menu_new_chat: String,
    pub menu_next_model: String,
    pub menu_settings: String,
    pub settings_window_title: String,
    pub settings_usage_limits: String,
    pub upgrade_usage_settings_help: String,
    pub usage_reload: String,
    pub usage_retry: String,
    pub usage_error: String,
    pub usage_learn_more: String,
    pub usage_info_a11y: String,
    pub usage_updated_just_now: String,
    pub usage_updated_min_ago: Regex,
    pub usage_percent_used: Regex,
    pub usage_resets_at: Regex,
    pub usage_resets_datetime: Regex,
    pub usage_credits_remaining: Regex,
    pub tier_labels: Vec<String>,
    pub input_help: Vec<String>,
    pub collapsed_values: Vec<String>,
    pub processing_headers: Vec<String>,
    pub waiting_input: String,
    pub stopped: String,
    pub details_labels: Vec<String>,
    pub disclaimers: Vec<String>,
    pub quota_exhausted: Vec<String>,
    pub upgrade_banner: Vec<String>,
    pub quota_low: Vec<String>,
    /// Start of the error Gemini shows instead of an answer when the usage limit refuses a turn
    /// (e.g. "已达到用量上限。改用 Flash-Lite 继续。（1173）"). It comes from the server, not the
    /// app bundle, so this is the observed text; other languages rely on `quota_exhausted`.
    pub usage_limit_notice: Vec<String>,
    pub login_button: String,
    pub badge_in_progress: String,
    pub badge_needs_attention: String,
    pub badge_ready: String,
    pub menu_delete: String,
    /// "Run “X”?" in the UI language plus English; Gemini renders MCP confirmations in either.
    pub run_tool_title: Vec<Regex>,
    pub model_choose: Regex,
    pub auto_model_label: String,
    pub model_with_thinking_fmt: String,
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
            menu_settings: t("MENU_SETTINGS", "Settings…"),
            settings_window_title: t("OMNICHAT_WINDOW_SETTINGS_TITLE", "Settings"),
            settings_usage_limits: t("SETTINGS_STATE_USAGE_LIMITS", "Usage limits"),
            upgrade_usage_settings_help: t(
                "M10N_UPGRADE_BUTTON_USAGE_SETTINGS_HELP",
                "Opens usage settings",
            ),
            usage_reload: t("USAGE_LIMITS_RELOAD", "Reload"),
            usage_retry: t("USAGE_LIMITS_RETRY", "Retry"),
            usage_error: t("USAGE_LIMITS_ERROR", "Unable to load usage information."),
            usage_learn_more: t("USAGE_LIMITS_LEARN_MORE", "Learn more"),
            usage_info_a11y: t("USAGE_LIMITS_INFO_BUTTON_A11Y_LABEL", "Info"),
            usage_updated_just_now: t("USAGE_LIMITS_UPDATED_JUST_NOW", "Updated just now"),
            usage_updated_min_ago: s.pattern("USAGE_LIMITS_UPDATED_MIN_AGO", "Updated %d min ago"),
            usage_percent_used: s.pattern("USAGE_LIMITS_PERCENT_USED", "%d%% used"),
            usage_resets_at: s.pattern("USAGE_LIMITS_RESETS_AT", "Resets at %@"),
            usage_resets_datetime: s.pattern("USAGE_LIMITS_RESETS_DATETIME", "Resets %1$@ at %2$@"),
            usage_credits_remaining: s
                .pattern("USAGE_LIMITS_CREDITS_REMAINING", "%lld credits remaining"),
            tier_labels: {
                let mut v = all(&[
                    ("SIDEBAR_TIER_PLUS_LABEL", "Plus"),
                    ("SIDEBAR_TIER_PRO_LABEL", "Pro"),
                    ("SIDEBAR_TIER_ULTRA_LABEL", "Ultra"),
                    ("SIDEBAR_WORK_ACCOUNT_LABEL", "Work"),
                ]);
                for extra in ["Plus", "Pro", "Ultra", "Work"] {
                    if !v.iter().any(|x| x == extra) {
                        v.push(extra.to_string());
                    }
                }
                v
            },
            input_help: all(&[
                ("CHAT_INPUT_HELP", "Enter your prompt for Gemini"),
                (
                    "CHAT_INPUT_HELP_WITH_MENTIONS",
                    "Enter your prompt for Gemini",
                ),
                (
                    "CHAT_INPUT_HELP_WITH_INPUT_REDESIGN_MENTIONS",
                    "Enter your prompt for Gemini",
                ),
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
            waiting_input: t(
                "PROCESSING_TIMELINE_WAITING_FOR_INPUT_INLINE",
                "Waiting for input",
            ),
            stopped: t("CHAT_BUBBLE_STOPPED_RESPONSE", "You stopped this response"),
            details_labels: {
                let mut v = vec![
                    "Details".to_string(),
                    t("PROCESSING_TIMELINE_DETAILS_BUTTON", "Details"),
                ];
                v.dedup();
                v
            },
            disclaimers: all(&[
                (
                    "GENERAL_DISCLAIMER_MESSAGE_VIEW_MESSAGE_O18_DEFAULT",
                    "Gemini is AI and can make mistakes.",
                ),
                (
                    "GENERAL_DISCLAIMER_MESSAGE_VIEW_MESSAGE_U18_DEFAULT",
                    "Gemini is AI and can make mistakes.",
                ),
                (
                    "FACTUALITY_DISCLAIMER_NON_EEA_O18_WITHOUT_LINK_V3",
                    "Gemini is AI and can make mistakes.",
                ),
                (
                    "FACTUALITY_DISCLAIMER_NON_EEA_U18_WITHOUT_LINK_V3",
                    "Gemini is AI and can make mistakes.",
                ),
            ]),
            quota_exhausted: all(&[(
                "RemyQuotaExhaustedBannerTitle",
                "You've reached your current usage limit",
            )]),
            upgrade_banner: all(&[(
                "CHAT_FOOTER_REMY_UPGRADE_BANNER_HEADLINE",
                "Upgrade to assign tasks to Gemini",
            )]),
            quota_low: all(&[("RemyLowQuotaBannerTitle", "You're running low on usage")]),
            usage_limit_notice: vec!["已达到用量上限".to_string()],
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
            auto_model_label: t("PERIODIC_TABLE_AUTO_MODE_LABEL", "Auto"),
            model_with_thinking_fmt: t("MODEL_SELECTOR_MODEL_WITH_THINKING_LEVEL", "%1$@ %2$@"),
            sidebar_badge: s.pattern("SIDEBAR_ROW_TASK_BADGE_ACCESSIBILITY_LABEL", "%1$@, %2$@"),
            strings: s,
        }
    }

    pub fn lang(&self) -> &str {
        &self.strings.lang
    }

    pub fn is_input(&self, n: &Node) -> bool {
        n.role == "AXTextArea"
            && self
                .input_help
                .iter()
                .any(|h| n.help.starts_with(h.as_str()))
    }

    pub fn model_name(&self, desc: &str) -> Option<String> {
        self.model_choose
            .captures(desc)
            .map(|c| c[1].trim().to_string())
    }

    /// True if `name` is Gemini's Ask-mode "Auto" router label rather than a concrete Task Mode model.
    pub fn is_auto_model(&self, name: &str) -> bool {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return false;
        }
        let want = self.auto_model_label.trim();
        (!want.is_empty() && trimmed.eq_ignore_ascii_case(want))
            || trimmed.eq_ignore_ascii_case("auto")
            || matches!(trimmed, "自动" | "自動")
    }

    /// If `candidate` is a thinking-level variant of one of `base_models` formatted via
    /// `MODEL_SELECTOR_MODEL_WITH_THINKING_LEVEL` (e.g. `"%1$@ %2$@"` -> `"Carbon 高"`),
    /// returns the matching base model (`"Carbon"`).
    pub fn thinking_variant_base<'a>(
        &self,
        candidate: &str,
        base_models: &'a [String],
    ) -> Option<&'a str> {
        let cand = candidate.trim();
        if cand.is_empty() {
            return None;
        }
        let fmt = self.model_with_thinking_fmt.as_str();
        base_models
            .iter()
            .map(String::as_str)
            .filter(|base| !base.is_empty() && *base != cand)
            .filter(|base| {
                if let (Some(p1), Some(p2)) = (fmt.find("%1$@"), fmt.find("%2$@")) {
                    if p1 < p2 {
                        let prefix = format!("{}{}", &fmt[..p1], base);
                        let mid = &fmt[p1 + 4..p2];
                        let suffix = &fmt[p2 + 4..];
                        if let Some(rest) = cand.strip_prefix(&prefix) {
                            if let Some(rest) = rest.strip_prefix(mid) {
                                if let Some(level) = rest.strip_suffix(suffix) {
                                    return !level.trim().is_empty();
                                }
                            }
                        }
                        return false;
                    } else if p2 < p1 {
                        let prefix = &fmt[..p2];
                        let mid = &fmt[p2 + 4..p1];
                        let suffix = format!("{}{}", base, &fmt[p1 + 4..]);
                        if let Some(rest) = cand.strip_prefix(prefix) {
                            if let Some(rest) = rest.strip_suffix(&suffix) {
                                if let Some(level) = rest.strip_suffix(mid) {
                                    return !level.trim().is_empty();
                                }
                            }
                        }
                        return false;
                    }
                }
                cand.strip_prefix(base)
                    .map(|rest| rest.starts_with(' ') && !rest.trim().is_empty())
                    .unwrap_or(false)
            })
            .max_by_key(|base| base.len())
    }

    /// Filter raw `Next Model` shortcut labels down to canonical Task Mode base models:
    /// strips Ask-mode `"Auto"` (`自动`) and flattened thinking-level variants (`"Carbon 中"`, `"Carbon 高"`).
    pub fn normalize_task_models(&self, raw: &[String]) -> Vec<String> {
        let mut non_auto: Vec<String> = Vec::with_capacity(raw.len());
        for item in raw {
            let trimmed = item.trim();
            if trimmed.is_empty() || self.is_auto_model(trimmed) {
                continue;
            }
            if !non_auto.iter().any(|x| x == trimmed) {
                non_auto.push(trimmed.to_string());
            }
        }
        let base_only: Vec<String> = non_auto
            .iter()
            .filter(|m| self.thinking_variant_base(m, &non_auto).is_none())
            .cloned()
            .collect();
        if base_only.is_empty() {
            non_auto
        } else {
            base_only
        }
    }
}

// ---------------------------------------------------------------------------
// Sidebar

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub enum Badge {
    InProgress,
    NeedsAttention,
    Ready,
    Other(String),
}

impl Badge {
    pub fn key_str(&self) -> &'static str {
        match self {
            Badge::InProgress => "inProgress",
            Badge::NeedsAttention => "needsAttention",
            Badge::Ready => "ready",
            Badge::Other(_) => "other",
        }
    }
}

#[derive(Clone, Debug, serde::Serialize)]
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
            let Some(id) = n.id.strip_prefix(ids::SIDEBAR_ROW_PREFIX) else {
                return;
            };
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
            out.push(SidebarEntry {
                chat_id: id.to_string(),
                title,
                badge,
                badge_text,
                selected: n.selected,
            });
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
            if trimmed.starts_with("[DSH ") || kids[0].node.id.starts_with("userMessage") {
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
    pub usage_settings_btn: Option<El>,
    pub account_tier: Option<String>,
    pub login_needed: bool,
    pub quota_exhausted: bool,
    pub upgrade_banner: bool,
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
        usage_settings_btn: None,
        account_tier: None,
        login_needed: false,
        quota_exhausted: false,
        upgrade_banner: false,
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
            if n.role == "AXColumn" && n.id == ids::CONTENT_COLUMN {
                // The table is the column's parent.
                p.transcript_table = t.el.parent();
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
    p
}

// ---------------------------------------------------------------------------
// Usage Limits (SettingsWindow -> UsageLimitsSettingsView)

pub fn is_usage_limits_view_loaded(sel: &Selectors, settings_win: &Tree) -> bool {
    if settings_win
        .find(&|n| {
            n.id == ids::USAGE_LIMITS_INFO
                || n.id == ids::USAGE_LIMITS_LEARN_MORE
                || n.id == ids::SMART_MODEL_TOGGLE
                || n.id == ids::SMART_MODEL_LEARN_MORE
        })
        .is_some()
    {
        return true;
    }
    let parsed = parse_usage_limits(sel, settings_win);
    !parsed.pools.is_empty() || parsed.credits_remaining.is_some() || parsed.error.is_some()
}

fn collect_usage_detail_lines(tree: &Tree, out: &mut Vec<String>, stop: &mut bool) {
    if *stop {
        return;
    }
    let n = &tree.node;
    if n.id == ids::SETTINGS_SIDEBAR_LIST
        || n.id == ids::SETTINGS_SEARCH_FIELD
        || n.role == "AXToolbar"
    {
        return;
    }
    if n.id == ids::SMART_MODEL_TOGGLE || n.id == ids::SMART_MODEL_LEARN_MORE {
        *stop = true;
        return;
    }
    if n.role == "AXStaticText" || n.role == "AXHeading" {
        let raw = if !n.value.trim().is_empty() {
            n.value.trim()
        } else if !n.desc.trim().is_empty() {
            n.desc.trim()
        } else {
            n.title.trim()
        };
        if !raw.is_empty() && out.last().map(String::as_str) != Some(raw) {
            out.push(raw.to_string());
        }
    }
    for k in &tree.kids {
        collect_usage_detail_lines(k, out, stop);
        if *stop {
            break;
        }
    }
}

pub fn parse_usage_limits(sel: &Selectors, settings_win: &Tree) -> QuotaDetails {
    let mut lines = Vec::new();
    let mut stop = false;
    collect_usage_detail_lines(settings_win, &mut lines, &mut stop);
    parse_usage_limits_lines(sel, &lines)
}

#[derive(Default)]
struct PartialPool {
    title: Option<String>,
    percent_used: Option<u8>,
    reset_text: Option<String>,
    is_datetime_reset: bool,
}

fn classify_pool_kind(
    title: &str,
    is_datetime_reset: bool,
    index: usize,
    has_five_hour: bool,
    has_weekly: bool,
) -> QuotaPoolKind {
    let lower = title.to_lowercase();
    if lower.contains('5')
        || lower.contains("five")
        || lower.contains("hour")
        || title.contains("小时")
        || lower.contains("session")
        || title.contains("当前")
    {
        return QuotaPoolKind::FiveHour;
    }
    if lower.contains("week")
        || title.contains('周')
        || lower.contains('7')
        || lower.contains("seven")
    {
        return QuotaPoolKind::Weekly;
    }
    if !has_five_hour && !is_datetime_reset && index == 0 {
        QuotaPoolKind::FiveHour
    } else if !has_weekly && (is_datetime_reset || index == 1) {
        QuotaPoolKind::Weekly
    } else {
        QuotaPoolKind::Other
    }
}

fn extract_digits_u8(raw: &str) -> Option<u8> {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<u16>().ok().map(|v| v.min(100) as u8)
}

fn extract_digits_i64(raw: &str) -> Option<i64> {
    let digits: String = raw
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '-')
        .collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok()
}

fn normalize_reset_text(raw: &str) -> String {
    // Gemini's zh_CN `重置时间：%1$@%2$@` concatenates e.g. `"12月 15"` + `"20:02"` into `"重置时间：12月 1520:02"`.
    let glued_zh = Regex::new(r"(\d{1,2})月\s*(\d{1,2})(\d{2}:\d{2})").unwrap();
    glued_zh
        .replace(raw.trim(), "${1}月${2}日 ${3}")
        .into_owned()
}

pub fn parse_usage_limits_lines(sel: &Selectors, lines: &[String]) -> QuotaDetails {
    let fallback_pct =
        Regex::new(r"(?i)^(?:已使用\s*(\d{1,3})\s*%|(\d{1,3})\s*%\s*used)$").unwrap();
    let mut details = QuotaDetails {
        synced_at_ms: now_ms(),
        ..Default::default()
    };

    let mut partials: Vec<PartialPool> = Vec::new();
    let mut cur = PartialPool::default();

    let flush = |cur: &mut PartialPool, partials: &mut Vec<PartialPool>| {
        if cur.percent_used.is_some() {
            partials.push(std::mem::take(cur));
        }
    };

    for raw in lines {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line == sel.usage_error
            || line == "Unable to load usage information."
            || line == "无法加载使用情况信息。"
        {
            details.error = Some(line.to_string());
            continue;
        }
        if line == sel.usage_updated_just_now || sel.usage_updated_min_ago.is_match(line) {
            details.source_updated_text = Some(line.to_string());
            continue;
        }
        if let Some(c) = sel.usage_credits_remaining.captures(line) {
            if let Some(n) = extract_digits_i64(&c[1]) {
                details.credits_remaining = Some(n);
            }
            details.credits_text = Some(line.to_string());
            continue;
        }
        if let Some(pct) = sel
            .usage_percent_used
            .captures(line)
            .and_then(|c| extract_digits_u8(&c[1]))
            .or_else(|| {
                fallback_pct.captures(line).and_then(|c| {
                    c.get(1)
                        .or_else(|| c.get(2))
                        .and_then(|m| extract_digits_u8(m.as_str()))
                })
            })
        {
            if cur.percent_used.is_some() {
                flush(&mut cur, &mut partials);
            }
            cur.percent_used = Some(pct);
            continue;
        }
        let is_dt_reset = sel.usage_resets_datetime.is_match(line);
        let is_at_reset = !is_dt_reset
            && (sel.usage_resets_at.is_match(line)
                || line.starts_with("重置时间")
                || line.starts_with("Resets "));
        if is_dt_reset || is_at_reset {
            if cur.reset_text.is_some() && cur.percent_used.is_some() {
                flush(&mut cur, &mut partials);
            }
            cur.reset_text = Some(normalize_reset_text(line));
            cur.is_datetime_reset = is_dt_reset;
            continue;
        }

        // Ignore page headers, button tooltips, and long explanatory paragraphs.
        if line == sel.settings_usage_limits
            || line == sel.settings_window_title
            || line == sel.usage_reload
            || line == sel.usage_retry
            || line == sel.usage_learn_more
            || line == sel.usage_info_a11y
            || matches!(
                line,
                "Settings" | "设置" | "Usage limits" | "用量限额" | "Learn more" | "了解详情"
            )
            || line.starts_with("http://")
            || line.starts_with("https://")
            || line.chars().count() > 48
        {
            continue;
        }

        // Pool title candidate.
        if cur.percent_used.is_some() {
            flush(&mut cur, &mut partials);
        }
        cur.title = Some(line.to_string());
    }
    flush(&mut cur, &mut partials);

    let mut has_five_hour = false;
    let mut has_weekly = false;
    for (idx, p) in partials.into_iter().enumerate() {
        let Some(pct) = p.percent_used else { continue };
        let raw_title = p.title.unwrap_or_default();
        let kind = classify_pool_kind(
            &raw_title,
            p.is_datetime_reset,
            idx,
            has_five_hour,
            has_weekly,
        );
        match kind {
            QuotaPoolKind::FiveHour => has_five_hour = true,
            QuotaPoolKind::Weekly => has_weekly = true,
            QuotaPoolKind::Other => {}
        }
        let title = if raw_title.is_empty() {
            match kind {
                QuotaPoolKind::FiveHour => "5 小时额度".to_string(),
                QuotaPoolKind::Weekly => "周额度".to_string(),
                QuotaPoolKind::Other => format!("额度 #{}", idx + 1),
            }
        } else {
            raw_title
        };
        details.pools.push(QuotaPool {
            kind,
            title,
            percent_used: pct,
            percent_remaining: 100u8.saturating_sub(pct),
            reset_text: p.reset_text,
        });
    }

    details
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn sel_lang(lang: &str) -> Option<Selectors> {
        let app = Path::new("/Applications/Gemini.app");
        GeminiStrings::load(app, lang).map(Selectors::new)
    }

    #[test]
    fn selectors_resolve() {
        let Some(s) = sel_lang("zh_CN") else { return };
        assert!(s.new_chat.iter().any(|t| t == "发起新对话"));
        assert_eq!(s.menu_next_model, "下一个模型");
        assert_eq!(s.settings_usage_limits, "用量限额");
        assert_eq!(s.model_name("Neon，选择模型").as_deref(), Some("Neon"));
        let grab = |t: &str| {
            s.run_tool_title
                .iter()
                .find_map(|r| r.captures(t))
                .map(|c| c[1].to_string())
        };
        assert_eq!(grab("要运行“Edit”吗？").as_deref(), Some("Edit"));
        assert_eq!(grab("Run edit?").as_deref(), Some("edit"));
        assert!(s.processing_headers.iter().any(|h| h == "正在深入思考"));
        assert_eq!(s.badge_needs_attention, "需要注意");
        assert_eq!(s.waiting_input, "正在等待输入");
    }

    #[test]
    fn parses_usage_limits_zh_cn_and_en() {
        if let Some(s) = sel_lang("zh_CN") {
            let lines = vec![
                "用量限额".to_string(),
                "更新时间：刚刚".to_string(),
                "5 小时限额".to_string(),
                "已使用 18%".to_string(),
                "重置时间：上午7:15".to_string(),
                "每周限额".to_string(),
                "已使用 42%".to_string(),
                "重置时间：12月 1520:02".to_string(),
                "剩余点数：320".to_string(),
            ];
            let q = parse_usage_limits_lines(&s, &lines);
            assert_eq!(q.pools.len(), 2);
            assert_eq!(q.pools[0].kind, QuotaPoolKind::FiveHour);
            assert_eq!(q.pools[0].percent_used, 18);
            assert_eq!(q.pools[0].percent_remaining, 82);
            assert_eq!(q.pools[0].reset_text.as_deref(), Some("重置时间：上午7:15"));
            assert_eq!(q.pools[1].kind, QuotaPoolKind::Weekly);
            assert_eq!(q.pools[1].percent_used, 42);
            assert_eq!(q.pools[1].percent_remaining, 58);
            assert_eq!(
                q.pools[1].reset_text.as_deref(),
                Some("重置时间：12月15日 20:02")
            );
            assert_eq!(q.credits_remaining, Some(320));
            assert_eq!(q.source_updated_text.as_deref(), Some("更新时间：刚刚"));
        }

        if let Some(s) = sel_lang("en") {
            // Test alternate [Title, Reset, Percent] order as well.
            let lines = vec![
                "Usage limits".to_string(),
                "Updated 2 min ago".to_string(),
                "Current session (5 hours)".to_string(),
                "Resets at 7:15 AM".to_string(),
                "35% used".to_string(),
                "Weekly limit".to_string(),
                "Resets Mon at 8:00 AM".to_string(),
                "70% used".to_string(),
            ];
            let q = parse_usage_limits_lines(&s, &lines);
            assert_eq!(q.pools.len(), 2);
            assert_eq!(q.pools[0].kind, QuotaPoolKind::FiveHour);
            assert_eq!(q.pools[0].percent_used, 35);
            assert_eq!(q.pools[1].kind, QuotaPoolKind::Weekly);
            assert_eq!(q.pools[1].percent_used, 70);
            assert_eq!(q.source_updated_text.as_deref(), Some("Updated 2 min ago"));
        }
    }

    #[test]
    fn normalizes_task_models_stripping_auto_and_thinking_levels() {
        if let Some(s) = sel_lang("zh_CN") {
            let polluted = vec![
                "Carbon".to_string(),
                "Carbon 中".to_string(),
                "Carbon 高".to_string(),
                "自动".to_string(),
                "Hydrogen".to_string(),
                "Hydrogen 中".to_string(),
                "Hydrogen 高".to_string(),
                "Neon".to_string(),
                "Neon 中".to_string(),
                "Neon 高".to_string(),
            ];
            assert_eq!(
                s.normalize_task_models(&polluted),
                vec!["Carbon", "Hydrogen", "Neon"]
            );

            // Starting cycle while parked on a thinking-level variant still recovers all 3 base models.
            let rotated = vec![
                "Carbon 高".to_string(),
                "自动".to_string(),
                "Hydrogen".to_string(),
                "Hydrogen 中".to_string(),
                "Hydrogen 高".to_string(),
                "Neon".to_string(),
                "Neon 中".to_string(),
                "Neon 高".to_string(),
                "Carbon".to_string(),
                "Carbon 中".to_string(),
            ];
            let bases = s.normalize_task_models(&rotated);
            assert_eq!(bases, vec!["Hydrogen", "Neon", "Carbon"]);
            assert_eq!(s.thinking_variant_base("Carbon 高", &bases), Some("Carbon"));
            assert!(s.is_auto_model("自动"));
        }

        if let Some(s) = sel_lang("en") {
            // Multi-word base model names must not split prematurely.
            let multi_word = vec![
                "Auto".to_string(),
                "Gemini 3.1 Pro".to_string(),
                "Gemini 3.1 Pro Medium".to_string(),
                "Gemini 3.1 Pro High".to_string(),
                "Gemini 3.1 Flash".to_string(),
                "Gemini 3.1 Flash Medium".to_string(),
                "Gemini 3.1 Flash High".to_string(),
            ];
            assert_eq!(
                s.normalize_task_models(&multi_word),
                vec!["Gemini 3.1 Pro", "Gemini 3.1 Flash"]
            );
        }
    }

    #[test]
    fn usage_limit_banner_and_refusal_rows_are_not_parsed_as_answers() {
        let Some(s) = sel_lang("zh_CN") else { return };
        let el = El::app(std::process::id() as i32);
        let leaf = |role: &str, value: &str, desc: &str| Tree {
            node: Node {
                role: role.into(),
                value: value.into(),
                desc: desc.into(),
                ..Default::default()
            },
            el: el.clone(),
            kids: vec![],
        };
        // AXRow > AXCell > AXGroup(AXHostingView) > kids, as in Gemini's transcript.
        let row = |kids: Vec<Tree>| {
            let host = Tree {
                node: Node {
                    role: "AXGroup".into(),
                    subrole: "AXHostingView".into(),
                    ..Default::default()
                },
                el: el.clone(),
                kids,
            };
            let cell = Tree {
                node: Node {
                    role: "AXCell".into(),
                    ..Default::default()
                },
                el: el.clone(),
                kids: vec![host],
            };
            Tree {
                node: Node {
                    role: "AXRow".into(),
                    ..Default::default()
                },
                el: el.clone(),
                kids: vec![cell],
            }
        };
        let disclaimer = s.disclaimers.first().cloned().unwrap_or_default();
        let rows = vec![
            row(vec![leaf("AXHeading", "", "[DSH sid=s turn=t] 你好")]),
            row(vec![leaf(
                "AXStaticText",
                "已达到用量上限。改用 Flash-Lite 继续。（1173）",
                "",
            )]),
            row(vec![
                leaf("AXGroup", &disclaimer, &disclaimer),
                leaf("AXStaticText", "已达到当前用量限额", ""),
                leaf(
                    "AXStaticText",
                    "任务功能将在 12月9日20:02 再次使用。你也可以升级来获享更高用量限额。",
                    "",
                ),
                leaf("AXButton", "", "查看用量"),
            ]),
            row(vec![leaf(
                "AXStaticText",
                "",
                "已达到当前用量限额的原因是这一轮调用了太多工具。",
            )]),
        ];
        let parsed = parse_rows(&s, &rows);
        assert_eq!(parsed.len(), 4);
        assert!(matches!(parsed[0], Row::User(_)));
        assert!(matches!(parsed[1], Row::UsageLimit));
        assert!(matches!(parsed[2], Row::UsageLimit));
        // An answer that only starts with the same words stays an answer.
        match &parsed[3] {
            Row::Assistant(a) => assert!(a.markdown.as_deref().unwrap_or("").contains("太多工具")),
            other => panic!("expected an answer row, got {other:?}"),
        }
    }
}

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
    pub const SHARED_SIDEBAR_LIST: &str = "gemini_sidebar_list";
    pub const SHARED_SIDEBAR_ROW_PREFIX: &str = "gemini_sidebar_row_";
    pub const SIDEBAR_TASK_FILTER_MENU: &str = "sidebar.taskFilterMenu";
    pub const SHARED_SIDEBAR_FILTER_PREFIX: &str = "gemini_sidebar_section_header_filter_";
    pub const CODE_MODE: &str = "codeModeSwitcherButton";
    pub const ATTACHMENT_STRIP_REMOVE_BTN: &str = "kROBAttachmentStripRemoveButtonAXID";
    pub const CARD_BUTTON_PREFIX: &str = "tab_stop_";
    pub const SHEET_CONFIRM: &str = "action-button-1";
    pub const SHEET_CANCEL: &str = "action-button-2";

    // Settings & Usage Limits identifiers
    pub const SETTINGS_SIDEBAR_LIST: &str = "tab_stop_settings_sidebar_list";
    pub const SETTINGS_SEARCH_FIELD: &str = "settings_search_field";
    pub const USAGE_LIMITS_NAV: &str = "usageLimitsNavigation";
    pub const USAGE_LIMITS_INFO: &str = "usage_limits_info_popover";
    pub const USAGE_LIMITS_LEARN_MORE: &str = "usage_limits_learn_more";
    pub const SMART_MODEL_TOGGLE: &str = "smart_model_selection_toggle";
    pub const SMART_MODEL_LEARN_MORE: &str = "usage_limits_smart_model_learn_more";
}

pub fn strip_sidebar_row_id(id: &str) -> Option<&str> {
    id.strip_prefix(ids::SIDEBAR_ROW_PREFIX)
        .or_else(|| id.strip_prefix(ids::SHARED_SIDEBAR_ROW_PREFIX))
}

pub fn is_sidebar_row_id(id: &str) -> bool {
    strip_sidebar_row_id(id).is_some()
}

pub struct Selectors {
    pub strings: GeminiStrings,
    pub new_chat: Vec<String>,
    pub menu_new_chat: String,
    pub menu_next_model: String,
    pub menu_settings: String,
    pub menu_toggle_sidebar: String,
    pub menu_reload_chats: String,
    pub sidebar_toggle_labels: Vec<String>,
    pub sidebar_chats_section_titles: Vec<String>,
    pub sidebar_section_collapsed_values: Vec<String>,
    pub sidebar_task_filter_pattern: Regex,
    pub sidebar_task_filter_all: Vec<String>,
    pub temporary_chat_exit_labels: Vec<String>,
    pub temporary_chat_toggle_labels: Vec<String>,
    pub temporary_chat_zero_titles: Vec<String>,
    pub alert_cancel_labels: Vec<String>,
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
    pub preview_attachment_labels: Vec<String>,
    pub remove_attachment_labels: Vec<String>,
    pub remove_attachment_format: Regex,
    pub response_copy_labels: Vec<String>,
    pub response_copy_markdown_labels: Vec<String>,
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
            menu_toggle_sidebar: t("MENU_TOGGLE_SIDEBAR", "Toggle Sidebar"),
            menu_reload_chats: t("MENU_RELOAD_CHATS", "Reload"),
            sidebar_toggle_labels: all(&[
                ("SIDEBAR_TOGGLE_SIDEBAR", "Toggle Sidebar"),
                ("OMNICHAT_TOOLBAR_TOGGLE_SIDEBAR", "Toggle Sidebar"),
                (
                    "Sidebar_Header_ToggleSidebar_AccessibilityLabel",
                    "Hide sidebar",
                ),
            ]),
            sidebar_chats_section_titles: all(&[
                ("SIDEBAR_CHATS_SECTION_TITLE", "Chats"),
                ("Sidebar_Section_Conversations_Title", "Chats"),
                ("SIDEBAR_RECENT_TASKS_SECTION_TITLE", "Recent tasks"),
            ]),
            sidebar_section_collapsed_values: {
                let mut v = all(&[
                    ("SIDEBAR_SECTION_HEADER_COLLAPSED", "collapsed"),
                    (
                        "GEMINI_SIDEBAR_SECTION_HEADER_COLLAPSED_ACCESSIBILITY_VALUE",
                        "Collapsed",
                    ),
                ]);
                for extra in ["collapsed", "Collapsed", "已收起"] {
                    if !v.iter().any(|x| x == extra) {
                        v.push(extra.to_string());
                    }
                }
                v
            },
            sidebar_task_filter_pattern: s.pattern(
                "SIDEBAR_TASK_FILTER_ACCESSIBILITY_LABEL",
                "Filter chats by task state, %@",
            ),
            sidebar_task_filter_all: {
                let mut v = all(&[
                    ("SIDEBAR_TASK_FILTER_ALL", "All"),
                    ("Sidebar_Section_Conversations_Filter_All", "All"),
                ]);
                for extra in ["All", "全部"] {
                    if !v.iter().any(|x| x == extra) {
                        v.push(extra.to_string());
                    }
                }
                v
            },
            temporary_chat_exit_labels: all(&[(
                "TOOLTIP_EXIT_TEMPORARY_CHAT",
                "Exit temporary chat",
            )]),
            temporary_chat_toggle_labels: all(&[(
                "ACTIONS_BAR_TOGGLE_TEMPORARY_CHAT",
                "Temporary chat",
            )]),
            temporary_chat_zero_titles: all(&[("TEMP_ZERO_STATE_TITLE", "Temporary chat")]),
            alert_cancel_labels: {
                let mut v = all(&[
                    ("SIDEBAR_CANCEL_BUTTON", "Cancel"),
                    ("SCHEDULE_DELETE_ALERT_CANCEL", "Cancel"),
                    ("SUPERPROJECTS_DELETE_PROJECT_DIALOG_CANCEL", "Cancel"),
                ]);
                for extra in ["Cancel", "取消"] {
                    if !v.iter().any(|x| x == extra) {
                        v.push(extra.to_string());
                    }
                }
                v
            },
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
            usage_limit_notice: vec![
                "已达到用量上限".to_string(),
                "已達到用量上限".to_string(),
                "You've reached your usage limit.".to_string(),
                "You’ve reached your usage limit.".to_string(),
            ],
            login_button: t("LOGIN_BUTTON_TITLE", "Sign in"),
            badge_in_progress: t("SIDEBAR_TASK_BADGE_IN_PROGRESS", "In progress"),
            badge_needs_attention: t("SIDEBAR_TASK_BADGE_NEEDS_ATTENTION", "Needs attention"),
            badge_ready: t("SIDEBAR_TASK_BADGE_READY", "Ready"),
            menu_delete: t("CONVERSATION_CONTEXT_MENU_DELETE_TITLE", "Delete"),
            run_tool_title: {
                let mut v = vec![
                    s.pattern("MCPConfirmationRunToolTitleFormat", "Run %@?"),
                    s.pattern(
                        "InlineConfirmationToolAuthorizationTitleFormat",
                        "Allow Gemini to use %@?",
                    ),
                    s.pattern("MessagesConfirmationUseToolTitleFormat", "Use %@?"),
                ];
                for f in [
                    "Run %@?",
                    "Run “%@”?",
                    "要运行“%@”吗？",
                    "執行「%@」？",
                    "要執行「%@」嗎？",
                    "Allow Gemini to use %@?",
                    "Let Gemini use %@?",
                    "要允许 Gemini 使用“%@”吗？",
                    "Use %@?",
                    "要使用“%@”吗？",
                ] {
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
            preview_attachment_labels: all(&[("ATTACHMENT_PREVIEW_OPEN", "Preview attachment")]),
            remove_attachment_labels: all(&[
                ("CHAT_INPUT_REMOVE_ATTACHMENT", "Remove attachment"),
                ("ATTACHMENT_CHIP_REMOVE", "Remove attachment"),
                (
                    "IMAGE_EDITOR_ATTACHMENT_REMOVE_BUTTON_A11Y_LABEL",
                    "Remove reference image",
                ),
            ]),
            remove_attachment_format: s
                .pattern("ATTACHMENT_STRIP_REMOVE_ATTACHMENT_FORMAT", "Remove %@"),
            response_copy_labels: {
                let mut v = all(&[
                    ("RESPONSE_ACTIONS_COPY", "Copy response"),
                    ("RESPONSE_ACTIONS_COPY_AS_MARKDOWN", "Copy as Markdown"),
                    ("RESPONSE_ACTIONS_COPY_PLAIN", "Copy"),
                ]);
                for extra in [
                    "Copy response",
                    "Copy as Markdown",
                    "Copy",
                    "拷贝回复",
                    "复制回复",
                    "拷贝",
                    "复制",
                ] {
                    v.push(extra.to_string());
                }
                v.sort();
                v.dedup();
                v
            },
            response_copy_markdown_labels: {
                let mut v = all(&[
                    ("RESPONSE_ACTIONS_COPY_AS_MARKDOWN", "Copy as Markdown"),
                    ("RESPONSE_ACTIONS_COPY", "Copy response"),
                ]);
                for extra in [
                    "Copy as Markdown",
                    "拷贝为 Markdown",
                    "复制为 Markdown",
                    "Copy response",
                ] {
                    v.push(extra.to_string());
                }
                v.sort();
                v.dedup();
                v
            },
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

    fn matches_remove_attachment_label(&self, cand: &str) -> bool {
        let cand = cand.trim();
        if cand.is_empty() {
            return false;
        }
        self.remove_attachment_labels.iter().any(|l| l == cand)
            || self.remove_attachment_format.is_match(cand)
            || cand.eq_ignore_ascii_case("remove attachment")
            || cand == "移除附件"
            || cand == "移除附件項目"
            || (cand.starts_with("移除“") && cand.ends_with('”'))
    }

    pub fn is_composer_attachment_remove(&self, n: &Node) -> bool {
        if n.id == ids::ATTACHMENT_STRIP_REMOVE_BTN {
            return true;
        }
        if n.role != "AXButton" {
            return false;
        }
        for cand in [n.desc.trim(), n.title.trim(), n.help.trim()] {
            if self.matches_remove_attachment_label(cand) {
                return true;
            }
        }
        false
    }

    /// Matches the unhovered attachment chip button in Gemini's composer (`Preview attachment`),
    /// which exposes removal via a SwiftUI custom AX action rather than a visible child button.
    pub fn is_composer_attachment_preview(&self, n: &Node) -> bool {
        if n.role != "AXButton" {
            return false;
        }
        for cand in [n.desc.trim(), n.title.trim()] {
            if cand.is_empty() {
                continue;
            }
            if self.preview_attachment_labels.iter().any(|l| l == cand)
                || cand.eq_ignore_ascii_case("preview attachment")
            {
                return true;
            }
        }
        false
    }

    /// Matches SwiftUI custom AX action descriptors such as
    /// `"Name:移除附件\nTarget:0x0\nSelector:(null)"` or `"Name:Remove attachment\n..."`.
    pub fn is_remove_attachment_action_name(&self, action: &str) -> bool {
        let first_line = action.lines().next().unwrap_or(action).trim();
        let label = first_line
            .strip_prefix("Name:")
            .unwrap_or(first_line)
            .trim();
        self.matches_remove_attachment_label(label)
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
            let Some(id) = strip_sidebar_row_id(&n.id) else {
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

mod transcript;
mod usage;
pub use transcript::*;
pub use usage::*;

#[cfg(test)]
mod tests;

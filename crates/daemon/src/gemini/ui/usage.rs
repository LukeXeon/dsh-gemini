use super::*;
use std::sync::OnceLock;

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

pub(super) fn extract_digits_u8(raw: &str) -> Option<u8> {
    static PCT_NUM_RE: OnceLock<Regex> = OnceLock::new();
    let pct_re = PCT_NUM_RE.get_or_init(|| Regex::new(r"(\d{1,3})\s*[%％]").unwrap());
    if let Some(cap) = pct_re.captures(raw) {
        if let Ok(v) = cap[1].parse::<u16>() {
            return Some(v.min(100) as u8);
        }
    }

    static NUM_RUN_RE: OnceLock<Regex> = OnceLock::new();
    let num_re = NUM_RUN_RE.get_or_init(|| Regex::new(r"\d+").unwrap());
    let mut last_valid: Option<u8> = None;
    let mut last_any: Option<u16> = None;
    for m in num_re.find_iter(raw) {
        if let Ok(v) = m.as_str().parse::<u16>() {
            last_any = Some(v);
            if v <= 100 {
                last_valid = Some(v as u8);
            }
        }
    }
    last_valid.or_else(|| last_any.map(|v| v.min(100) as u8))
}

pub(super) fn extract_digits_i64(raw: &str) -> Option<i64> {
    static INT_RE: OnceLock<Regex> = OnceLock::new();
    let int_re = INT_RE.get_or_init(|| Regex::new(r"-?\d+(?:,\d{3})*").unwrap());
    let m = int_re.find(raw)?;
    let cleaned = m.as_str().replace(',', "");
    cleaned.parse::<i64>().ok()
}

pub(super) fn normalize_reset_text(raw: &str) -> String {
    // Gemini's zh_CN `重置时间：%1$@%2$@` concatenates e.g. `"12月 15"` + `"20:02"` into `"重置时间：12月 1520:02"`.
    static GLUED_ZH_RE: OnceLock<Regex> = OnceLock::new();
    let glued_zh =
        GLUED_ZH_RE.get_or_init(|| Regex::new(r"(\d{1,2})月\s*(\d{1,2})(\d{2}:\d{2})").unwrap());
    glued_zh
        .replace(raw.trim(), "${1}月${2}日 ${3}")
        .into_owned()
}

pub fn parse_usage_limits_lines(sel: &Selectors, lines: &[String]) -> QuotaDetails {
    static FALLBACK_PCT_RE: OnceLock<Regex> = OnceLock::new();
    let fallback_pct = FALLBACK_PCT_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:已使用\s*(\d{1,3})\s*%|(\d{1,3})\s*%\s*used)$").unwrap()
    });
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

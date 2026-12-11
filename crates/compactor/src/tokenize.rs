use std::collections::HashSet;
use std::sync::OnceLock;

use jieba_rs::Jieba;
use regex::Regex;
use unicode_segmentation::UnicodeSegmentation;

static JIEBA: OnceLock<Jieba> = OnceLock::new();
static ASCII_IDENT_RE: OnceLock<Regex> = OnceLock::new();
static BACKTICK_ENTITY_RE: OnceLock<Regex> = OnceLock::new();
static FILE_ENTITY_RE: OnceLock<Regex> = OnceLock::new();
static ERROR_CODE_RE: OnceLock<Regex> = OnceLock::new();
static STOPWORDS: OnceLock<HashSet<&'static str>> = OnceLock::new();

fn jieba() -> &'static Jieba {
    JIEBA.get_or_init(Jieba::new)
}

fn stopwords() -> &'static HashSet<&'static str> {
    STOPWORDS.get_or_init(|| {
        [
            // English
            "the", "a", "an", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with", "by",
            "from", "is", "are", "was", "were", "be", "been", "being", "have", "has", "had", "do",
            "does", "did", "will", "would", "could", "should", "may", "might", "can", "this",
            "that", "these", "those", "it", "its", "they", "them", "we", "our", "you", "your", "i",
            "me", "my", "as", "if", "then", "than", "so", "not", "no", "yes", "all", "any", "just",
            "now", "also", "here", "there", "when", // Chinese
            "的", "了", "在", "是", "我", "有", "和", "就", "不", "人", "都", "一", "一个", "上",
            "也", "很", "到", "说", "要", "去", "你", "会", "着", "没有", "看", "好", "自己", "这",
            "那", "把", "让", "给", "被", "对", "从", "向", "用", "为", "与", "及", "或", "而",
            "但", "但是", "然后", "已经", "可以", "一下",
        ]
        .into_iter()
        .collect()
    })
}

fn is_ascii_ident(s: &str) -> bool {
    let re = ASCII_IDENT_RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9_.-]+$").unwrap());
    re.is_match(s)
}

fn split_camel_and_delim(raw: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut prev_lower_or_digit = false;
    for ch in raw.chars() {
        if matches!(ch, '_' | '-' | '.' | '/' | ' ') {
            if !cur.is_empty() {
                parts.push(std::mem::take(&mut cur));
            }
            prev_lower_or_digit = false;
            continue;
        }
        if ch.is_ascii_uppercase() && prev_lower_or_digit && !cur.is_empty() {
            parts.push(std::mem::take(&mut cur));
        }
        cur.push(ch);
        prev_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
    }
    if !cur.is_empty() {
        parts.push(cur);
    }
    parts
}

/// Hybrid tokenizer combining `jieba-rs` CJK search segmentation with
/// camelCase / snake_case / path-segment identifier splitting.
pub fn tokenize_hybrid(text: &str) -> Vec<String> {
    let sw = stopwords();
    let mut out = Vec::new();
    for seg in jieba().cut_for_search(text, true) {
        let raw = seg.trim();
        if raw.is_empty() {
            continue;
        }
        if !raw.chars().any(|c| c.is_alphanumeric()) {
            continue;
        }
        if is_ascii_ident(raw) {
            let lower = raw.to_ascii_lowercase();
            if lower.len() >= 2 && !sw.contains(lower.as_str()) {
                out.push(lower.clone());
            }
            let subs = split_camel_and_delim(raw);
            if subs.len() > 1 {
                for sub in subs {
                    let s = sub.to_ascii_lowercase();
                    if s.len() >= 2 && s != lower && !sw.contains(s.as_str()) {
                        out.push(s);
                    }
                }
            }
            continue;
        }
        let lower = raw.to_lowercase();
        if !sw.contains(lower.as_str()) {
            out.push(lower);
        }
    }
    out
}

/// Extracts CJK character bigrams and ASCII trigrams for fuzzy semantic matching
/// across synonyms, morphological variants, and mixed Chinese/English technical prose.
pub fn extract_char_ngrams(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cjk_run: Vec<char> = Vec::new();
    let mut ascii_run = String::new();

    let flush_cjk = |run: &mut Vec<char>, dst: &mut Vec<String>| {
        if run.len() >= 2 {
            for win in run.windows(2) {
                let mut g = String::with_capacity(6);
                g.push(win[0]);
                g.push(win[1]);
                dst.push(g);
            }
        }
        run.clear();
    };
    let flush_ascii = |run: &mut String, dst: &mut Vec<String>| {
        if run.len() >= 3 {
            let lower = run.to_ascii_lowercase();
            let bytes = lower.as_bytes();
            for win in bytes.windows(3).take(16) {
                if let Ok(s) = std::str::from_utf8(win) {
                    dst.push(s.to_string());
                }
            }
        }
        run.clear();
    };

    for ch in text.chars() {
        if ('\u{4E00}'..='\u{9FFF}').contains(&ch) {
            flush_ascii(&mut ascii_run, &mut out);
            cjk_run.push(ch);
        } else if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut out);
            ascii_run.push(ch);
        } else {
            flush_cjk(&mut cjk_run, &mut out);
            flush_ascii(&mut ascii_run, &mut out);
        }
    }
    flush_cjk(&mut cjk_run, &mut out);
    flush_ascii(&mut ascii_run, &mut out);
    out
}

/// Extracts high-value coding entities (file paths, backticked symbols, error codes)
/// so cross-turn sentences referencing the same artifact share strong causal graph edges.
pub fn extract_code_entities(text: &str) -> HashSet<String> {
    let mut entities = HashSet::new();
    let bt_re = BACKTICK_ENTITY_RE.get_or_init(|| Regex::new(r"`([^`\n]{2,80})`").unwrap());
    for cap in bt_re.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            let norm = m.as_str().trim().to_ascii_lowercase();
            if norm.len() >= 2 && !norm.contains(' ') {
                entities.insert(norm);
            }
        }
    }

    let file_re = FILE_ENTITY_RE.get_or_init(|| {
        Regex::new(r"(?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}\b|\b[A-Za-z0-9_.-]+\.(?:ts|tsx|rs|js|mjs|json|md|sh|toml|yml|yaml|css)\b").unwrap()
    });
    for m in file_re.find_iter(text) {
        entities.insert(m.as_str().to_ascii_lowercase());
    }

    let err_re =
        ERROR_CODE_RE.get_or_init(|| Regex::new(r"\b(?:TS\d{4}|E\d{4}|ERR_[A-Z0-9_]+)\b").unwrap());
    for m in err_re.find_iter(text) {
        entities.insert(m.as_str().to_ascii_lowercase());
    }
    entities
}

/// Splits text into bounded sentence/code-block units respecting Markdown line structure,
/// CJK punctuation, and Unicode sentence boundaries while skipping bare headings/dividers
/// and avoiding mid-code splits like `const ok = !` or `1.`.
pub fn split_into_units(text: &str) -> Vec<String> {
    let mut units = Vec::new();
    let mut in_fence = false;
    let mut fence_buf = String::new();

    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") {
            if in_fence {
                fence_buf.push(' ');
                fence_buf.push_str(trimmed);
                let compact = collapse_whitespace(&fence_buf);
                if compact.chars().count() >= 16 {
                    units.push(truncate_chars(&compact, 260));
                }
                fence_buf.clear();
                in_fence = false;
            } else {
                in_fence = true;
                fence_buf.clear();
                fence_buf.push_str(trimmed);
            }
            continue;
        }
        if in_fence {
            if fence_buf.len() < 512 {
                fence_buf.push(' ');
                fence_buf.push_str(trimmed);
            }
            continue;
        }
        if trimmed.is_empty() || is_structural_noise_line(trimmed) {
            continue;
        }

        // Keep short/medium Markdown bullet or numbered lines intact so `1. foo` or `const ok = !x`
        // never gets shattered into dangling fragments.
        let char_len = trimmed.chars().count();
        if char_len <= 180 {
            let compact = collapse_whitespace(trimmed);
            if compact.chars().count() >= 4 {
                units.push(compact);
            }
            continue;
        }

        let mut pending = String::new();
        for sent in trimmed.unicode_sentences() {
            for sub in split_cjk_sentences(sent) {
                let piece = collapse_whitespace(&sub);
                if piece.is_empty() {
                    continue;
                }
                if !pending.is_empty() {
                    pending.push(' ');
                    pending.push_str(&piece);
                    if !is_dangling_fragment(&pending) {
                        if pending.chars().count() >= 4 {
                            units.push(truncate_chars(&pending, 360));
                        }
                        pending.clear();
                    }
                } else if is_dangling_fragment(&piece) {
                    pending = piece;
                } else if piece.chars().count() >= 4 {
                    units.push(truncate_chars(&piece, 360));
                }
            }
        }
        if pending.chars().count() >= 4 {
            units.push(truncate_chars(&pending, 360));
        }
    }
    if in_fence {
        let compact = collapse_whitespace(&fence_buf);
        if compact.chars().count() >= 16 {
            units.push(truncate_chars(&compact, 260));
        }
    }
    units
}

fn is_structural_noise_line(trimmed: &str) -> bool {
    // Standalone Markdown headings (e.g. `### 1. 实现方案`), horizontal rules, and table dividers.
    if trimmed.starts_with('#') {
        let after_hashes = trimmed.trim_start_matches('#');
        if after_hashes.starts_with(' ') || after_hashes.is_empty() {
            return true;
        }
    }
    if trimmed.len() >= 3
        && trimmed
            .chars()
            .all(|c| matches!(c, '-' | '*' | '_' | '=' | ' '))
    {
        return true;
    }
    if trimmed.contains('|')
        && trimmed
            .chars()
            .all(|c| matches!(c, '|' | '-' | ':' | ' ' | '\t'))
    {
        return true;
    }
    false
}

fn is_dangling_fragment(s: &str) -> bool {
    let t = s.trim();
    if t.chars().count() < 12 {
        return true;
    }
    // Merge fragments cut right after an operator like `= !` or list number like `1.`.
    t.ends_with("= !") || t.ends_with("(!") || t.ends_with("&& !") || t.ends_with("|| !")
}

fn split_cjk_sentences(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in s.chars() {
        cur.push(ch);
        if matches!(ch, '。' | '！' | '？' | '\n') && !cur.trim().is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur);
    }
    out
}

pub fn collapse_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut iter = s.char_indices();
    match iter.nth(max_chars) {
        Some((byte_idx, _)) => format!("{}…", &s[..byte_idx]),
        None => s.to_string(),
    }
}

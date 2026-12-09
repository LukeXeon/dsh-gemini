//! Gemini's own localized strings, loaded from `Gemini.app/Contents/Resources/<lang>.lproj`.
//!
//! Elements without a stable AXIdentifier are located by the exact text Gemini renders for
//! a given localization key, so the driver works whatever UI language Gemini uses.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use regex::Regex;

pub struct GeminiStrings {
    pub lang: String,
    map: HashMap<String, String>,
}

fn resources(app: &Path) -> PathBuf {
    app.join("Contents").join("Resources")
}

fn load_table(path: &Path, into: &mut HashMap<String, String>) {
    if let Ok(v) = plist::Value::from_file(path) {
        if let Some(d) = v.as_dictionary() {
            for (k, v) in d {
                if let Some(s) = v.as_string() {
                    into.insert(k.clone(), s.to_string());
                }
            }
        }
    }
}

pub fn available_langs(app: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(resources(app))
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    e.file_name()
                        .to_str()
                        .and_then(|n| n.strip_suffix(".lproj"))
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

/// Candidate lproj names for BCP-47 tags such as `zh-Hans-CN`, `en-GB`, `pt-BR`.
pub fn lproj_candidates(tag: &str) -> Vec<String> {
    let parts: Vec<&str> = tag.split(['-', '_']).collect();
    let lang = parts.first().copied().unwrap_or("en").to_lowercase();
    let mut script = None;
    let mut region = None;
    for p in parts.iter().skip(1) {
        if p.len() == 4 {
            script = Some(p.to_string());
        } else if p.len() == 2 || p.len() == 3 {
            region = Some(p.to_uppercase());
        }
    }
    let mut out = Vec::new();
    if lang == "zh" {
        match (script.as_deref(), region.as_deref()) {
            (_, Some("HK")) | (_, Some("MO")) => out.push("zh_HK".into()),
            (Some("Hant"), _) | (_, Some("TW")) => out.push("zh_TW".into()),
            _ => out.push("zh_CN".into()),
        }
    }
    if let Some(r) = &region {
        out.push(format!("{lang}_{r}"));
    }
    out.push(lang.clone());
    out.push("en".into());
    out
}

/// Preferred UI languages for Gemini: its own override first, then the system list.
pub fn preferred_tags() -> Vec<String> {
    let mut tags = Vec::new();
    for args in [
        vec!["read", "com.google.GeminiMacOS", "AppleLanguages"],
        vec!["read", "-g", "AppleLanguages"],
    ] {
        if let Ok(out) = std::process::Command::new("/usr/bin/defaults")
            .args(&args)
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                for line in text.lines() {
                    let t = line
                        .trim()
                        .trim_matches(|c| c == ',' || c == '"' || c == '(' || c == ')')
                        .trim();
                    if !t.is_empty() {
                        tags.push(t.to_string());
                    }
                }
                if !tags.is_empty() {
                    break;
                }
            }
        }
    }
    if tags.is_empty() {
        tags.push("en".into());
    }
    tags
}

impl GeminiStrings {
    pub fn load(app: &Path, lang: &str) -> Option<GeminiStrings> {
        let dir = resources(app).join(format!("{lang}.lproj"));
        if !dir.is_dir() {
            return None;
        }
        let mut map = HashMap::new();
        // English first so keys missing from a localization still resolve.
        if lang != "en" {
            let en = resources(app).join("en.lproj");
            load_table(&en.join("App.strings"), &mut map);
            load_table(&en.join("Shared.strings"), &mut map);
        }
        load_table(&dir.join("App.strings"), &mut map);
        load_table(&dir.join("Shared.strings"), &mut map);
        if map.is_empty() {
            return None;
        }
        Some(GeminiStrings {
            lang: lang.to_string(),
            map,
        })
    }

    /// Pick the localization matching the user's language preferences.
    pub fn detect(app: &Path) -> Option<GeminiStrings> {
        let avail = available_langs(app);
        for tag in preferred_tags() {
            for cand in lproj_candidates(&tag) {
                if avail.contains(&cand) {
                    if let Some(s) = GeminiStrings::load(app, &cand) {
                        return Some(s);
                    }
                }
            }
        }
        GeminiStrings::load(app, "en")
    }

    /// Find the localization whose `key` equals `observed` (used to verify against the live UI).
    pub fn detect_by_observation(
        app: &Path,
        key: &str,
        observed: &[String],
    ) -> Option<GeminiStrings> {
        for lang in available_langs(app) {
            let mut m = HashMap::new();
            let dir = resources(app).join(format!("{lang}.lproj"));
            load_table(&dir.join("App.strings"), &mut m);
            load_table(&dir.join("Shared.strings"), &mut m);
            if let Some(v) = m.get(key) {
                if observed.iter().any(|o| o == v) {
                    return GeminiStrings::load(app, &lang);
                }
            }
        }
        None
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.map.get(key).map(String::as_str)
    }

    pub fn t(&self, key: &str, fallback: &str) -> String {
        self.get(key).unwrap_or(fallback).to_string()
    }

    /// Regex that matches the rendered form of a format string; `%@`-style placeholders become groups.
    pub fn pattern(&self, key: &str, fallback: &str) -> Regex {
        let fmt = self.get(key).unwrap_or(fallback);
        Regex::new(&format_to_regex(fmt))
            .unwrap_or_else(|_| Regex::new(&regex::escape(fmt)).unwrap())
    }
}

pub fn format_to_regex(fmt: &str) -> String {
    let placeholder = Regex::new(r"%%|%(\d+\$)?(@|lld|ld|d|u|lu|f|\.\d+f|s)").unwrap();
    let mut out = String::from("^");
    let mut last = 0;
    for m in placeholder.find_iter(fmt) {
        out.push_str(&regex::escape(&fmt[last..m.start()]));
        if m.as_str() == "%%" {
            out.push('%');
        } else {
            out.push_str("(.+?)");
        }
        last = m.end();
    }
    out.push_str(&regex::escape(&fmt[last..]));
    out.push('$');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates() {
        assert_eq!(lproj_candidates("zh-Hans-CN")[0], "zh_CN");
        assert_eq!(lproj_candidates("zh-Hant-HK")[0], "zh_HK");
        assert_eq!(lproj_candidates("zh-Hant")[0], "zh_TW");
        assert_eq!(
            lproj_candidates("en-GB")[..2],
            ["en_GB".to_string(), "en".to_string()]
        );
        assert_eq!(lproj_candidates("ja")[0], "ja");
    }

    #[test]
    fn format_regex() {
        let r = Regex::new(&format_to_regex("“%1$@”，%2$@")).unwrap();
        let c = r.captures("“DSH 连接测试”，进行中").unwrap();
        assert_eq!(&c[1], "DSH 连接测试");
        assert_eq!(&c[2], "进行中");
        let r2 = Regex::new(&format_to_regex("要运行“%@”吗？")).unwrap();
        assert_eq!(
            &r2.captures("要运行“Probe Edit”吗？").unwrap()[1],
            "Probe Edit"
        );
        let r3 = Regex::new(&format_to_regex("%@，选择模型")).unwrap();
        assert_eq!(&r3.captures("Neon 高，选择模型").unwrap()[1], "Neon 高");
        let r4 = Regex::new(&format_to_regex("已使用 %d%%")).unwrap();
        assert_eq!(&r4.captures("已使用 28%").unwrap()[1], "28");
        let r5 = Regex::new(&format_to_regex("%d%% used")).unwrap();
        assert_eq!(&r5.captures("65% used").unwrap()[1], "65");
    }

    #[test]
    fn loads_installed_gemini_if_present() {
        let app = Path::new("/Applications/Gemini.app");
        if !app.exists() {
            return;
        }
        let s = GeminiStrings::load(app, "zh_CN").unwrap();
        assert_eq!(s.get("CHAT_INPUT_MODE_ASSIGN"), Some("任务"));
        assert_eq!(s.get("MENU_NEXT_MODEL"), Some("下一个模型"));
    }
}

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
            .map(|c| {
                c[1].trim_matches(|ch| matches!(ch, '“' | '”' | '"' | '\'' | '「' | '」'))
                    .to_string()
            })
    };
    assert_eq!(grab("要运行“Edit”吗？").as_deref(), Some("Edit"));
    assert_eq!(grab("Run edit?").as_deref(), Some("edit"));
    assert_eq!(grab("Let Gemini use read?").as_deref(), Some("read"));
    assert_eq!(grab("Allow Gemini to use “Bash”?").as_deref(), Some("Bash"));
    assert_eq!(
        grab("要允许 Gemini 使用“Apply Patch”吗？").as_deref(),
        Some("Apply Patch")
    );
    assert_eq!(grab("執行「Job Output」？").as_deref(), Some("Job Output"));
    assert_eq!(
        grab("要使用“custom_local_mcp__dsh:bash”吗？").as_deref(),
        Some("custom_local_mcp__dsh:bash")
    );
    assert!(s.processing_headers.iter().any(|h| h == "正在深入思考"));
    assert_eq!(s.badge_needs_attention, "需要注意");
    assert_eq!(s.waiting_input, "正在等待输入");
    assert!(s.is_composer_attachment_remove(&Node {
        role: "AXButton".into(),
        id: ids::ATTACHMENT_STRIP_REMOVE_BTN.into(),
        ..Default::default()
    }));
    assert!(s.is_composer_attachment_remove(&Node {
        role: "AXButton".into(),
        desc: "移除“图片”".into(),
        ..Default::default()
    }));
    assert!(s.is_composer_attachment_remove(&Node {
        role: "AXButton".into(),
        desc: "移除附件".into(),
        ..Default::default()
    }));
    assert!(s.is_composer_attachment_preview(&Node {
        role: "AXButton".into(),
        desc: "Preview attachment".into(),
        help: "7BEEB633-808D-4B72-8344-566B577E550E.png".into(),
        ..Default::default()
    }));
    assert!(!s.is_composer_attachment_preview(&Node {
        role: "AXButton".into(),
        desc: "提交".into(),
        ..Default::default()
    }));
    assert!(s.is_remove_attachment_action_name("Name:移除附件\nTarget:0x0\nSelector:(null)"));
    assert!(
        s.is_remove_attachment_action_name("Name:Remove attachment\nTarget:0x0\nSelector:(null)")
    );
    assert!(!s.is_remove_attachment_action_name("AXPress"));
    assert!(!s.is_remove_attachment_action_name("Name:拷贝\nTarget:0x0\nSelector:(null)"));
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
        row(vec![leaf(
            "AXHeading",
            "",
            "<dsh-turn sid=\"s\" turn=\"t\" mcp=\"dsh\" /> 你好",
        )]),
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

#[test]
fn submission_acceptance_rejects_missing_input_and_merges_multi_row_assistant_turns() {
    assert!(!is_composer_submission_accepted(
        false, "", false, true, true
    ));
    assert!(!is_composer_submission_accepted(
        false, "", false, true, false
    ));
    assert!(!is_composer_submission_accepted(
        true,
        "<dsh-turn sid=\"s\" turn=\"1\" mcp=\"dsh\" /> prompt",
        false,
        true,
        true
    ));
    assert!(is_composer_submission_accepted(false, "", true, true, true));
    assert!(is_composer_submission_accepted(
        true, "   ", false, false, false
    ));
    assert!(is_composer_submission_accepted(
        true, "residual", false, true, false
    ));

    let status_row = AssistantRow {
        heading: Some("正在深入思考".into()),
        steps: vec!["读取文件".into()],
        ..Default::default()
    };
    let body_row = AssistantRow {
        markdown: Some("最终回答正文".into()),
        steps: vec!["读取文件".into(), "生成结论".into()],
        finished: true,
        card: Some(Card {
            title: "要运行“bash”吗？".into(),
            tool_display: Some("bash".into()),
            details: String::new(),
            buttons: vec![CardButton {
                label: "允许一次".into(),
                id: "tab_stop_allow".into(),
            }],
        }),
        ..Default::default()
    };
    let merged = merge_assistant_rows([&status_row, &body_row]).unwrap();
    assert_eq!(merged.markdown.as_deref(), Some("最终回答正文"));
    assert_eq!(merged.steps, vec!["读取文件", "生成结论"]);
    assert!(merged.finished);
    assert!(merged.card.is_some());

    assert_eq!(
        strip_sidebar_row_id("sidebar.conversation.c_456"),
        Some("c_456")
    );
}

#[test]
fn parse_assistant_preserves_bracket_prefixed_answers_and_plain_text_after_steps() {
    let Some(s) = sel_lang("zh_CN").or_else(|| sel_lang("en")) else {
        return;
    };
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

    let steps_group = Tree {
        node: Node {
            role: "AXGroup".into(),
            ..Default::default()
        },
        el: el.clone(),
        kids: vec![leaf("AXStaticText", "正在读取文件", "")],
    };

    let rows = vec![row(vec![
        steps_group,
        leaf("AXStaticText", "[AXPlaceholder]", ""),
        leaf("AXStaticText", "[object Object]", ""),
        leaf("AXStaticText", r#"[{"id":1,"ok":true}]"#, ""),
        leaf("AXStaticText", "[Google](https://google.com)", ""),
    ])];

    let parsed = parse_rows(&s, &rows);
    assert_eq!(parsed.len(), 1);
    match &parsed[0] {
        Row::Assistant(a) => {
            assert_eq!(a.steps, vec!["正在读取文件"]);
            let md = a
                .markdown
                .as_deref()
                .expect("plain text after steps must be preserved");
            assert!(md.contains(r#"[{"id":1,"ok":true}]"#), "got: {md}");
            assert!(md.contains("[Google](https://google.com)"), "got: {md}");
            assert!(!md.contains("[AXPlaceholder]"), "got: {md}");
            assert!(!md.contains("[object Object]"), "got: {md}");
        }
        other => panic!("expected assistant row, got {other:?}"),
    }
}

#[test]
fn parse_rows_does_not_misclassify_lone_heading_after_assistant_or_usage_limit() {
    let Some(s) = sel_lang("zh_CN").or_else(|| sel_lang("en")) else {
        return;
    };
    let el = El::app(std::process::id() as i32);
    let leaf_with_id = |role: &str, id: &str, value: &str, desc: &str| Tree {
        node: Node {
            role: role.into(),
            id: id.into(),
            value: value.into(),
            desc: desc.into(),
            ..Default::default()
        },
        el: el.clone(),
        kids: vec![],
    };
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

    let quota_text = s
        .quota_exhausted
        .first()
        .cloned()
        .unwrap_or_else(|| "已达到当前用量限额".to_string());

    let rows = vec![
        // First unmarked heading is still treated as a manual user prompt.
        row(vec![leaf_with_id("AXHeading", "", "", "初始问题")]),
        // Assistant answer body.
        row(vec![leaf_with_id("AXStaticText", "", "阶段一回答", "")]),
        // Lone non-processing heading after Assistant must stay Assistant, not User.
        row(vec![leaf_with_id("AXHeading", "", "", "总结与下一步")]),
        // Usage limit banner.
        row(vec![leaf_with_id("AXStaticText", "", &quota_text, "")]),
        // Lone non-processing heading after UsageLimit must stay Assistant, not User.
        row(vec![leaf_with_id("AXHeading", "", "", "降级说明")]),
        // Explicit <dsh-turn ... or userMessage* heading is recognized as User.
        row(vec![leaf_with_id(
            "AXHeading",
            "",
            "",
            "<dsh-turn sid=\"s\" turn=\"2\" mcp=\"dsh\" /> 追问",
        )]),
        row(vec![leaf_with_id(
            "AXHeading",
            "userMessage_3",
            "",
            "第三次提问",
        )]),
    ];

    let parsed = parse_rows(&s, &rows);
    assert_eq!(parsed.len(), 7);
    assert!(matches!(parsed[0], Row::User(ref t) if t == "初始问题"));
    assert!(matches!(parsed[1], Row::Assistant(_)));
    assert!(matches!(parsed[2], Row::Assistant(_)));
    assert!(matches!(parsed[3], Row::UsageLimit));
    assert!(matches!(parsed[4], Row::Assistant(_)));
    assert!(matches!(parsed[5], Row::User(ref t) if t.starts_with("<dsh-turn ")));
    assert!(matches!(parsed[6], Row::User(ref t) if t == "第三次提问"));
}

#[test]
fn unwrap_dsh_markdown_envelope_preserves_nested_fences_and_streams_cleanly() {
    // Gemini 1.153.4 normalizes outer ~~~~dsh-md to ```dsh-md with nested ```rust blocks.
    let wrapped = "```dsh-md\n### 标题\n- 链接：[setup.rs](</tmp/setup.rs#L1>)\n```rust\nfn hi() {}\n```\n\n```";
    assert_eq!(
        transcript::unwrap_dsh_markdown_envelope(wrapped, true),
        "### 标题\n- 链接：[setup.rs](</tmp/setup.rs#L1>)\n```rust\nfn hi() {}\n```"
    );

    // Tilde envelope works identically.
    let tilde = "~~~~dsh-md\nhello `code`\n~~~~";
    assert_eq!(
        transcript::unwrap_dsh_markdown_envelope(tilde, true),
        "hello `code`"
    );

    // Streaming right after a nested closing fence keeps the nested fence intact.
    let streaming_nested = "```dsh-md\n```rust\nlet x = 1;\n```";
    assert_eq!(
        transcript::unwrap_dsh_markdown_envelope(streaming_nested, false),
        "```rust\nlet x = 1;\n```"
    );

    // Streaming partial closing fence is suppressed to avoid flicker.
    let streaming_tail = "~~~~dsh-md\n正文内容\n~~";
    assert_eq!(
        transcript::unwrap_dsh_markdown_envelope(streaming_tail, false),
        "正文内容"
    );

    // Plain unwrapped replies pass through untouched.
    let plain = "普通回复\n```rust\nfn a() {}\n```";
    assert_eq!(transcript::unwrap_dsh_markdown_envelope(plain, true), plain);

    // Streaming partial opening fences must be suppressed so computeMarkdownDelta never locks
    // onto a stray `~~~~dsh-m` prefix and swallows the real answer.
    for partial in [
        "~",
        "~~",
        "~~~",
        "~~~~",
        "~~~~d",
        "~~~~dsh-",
        "~~~~dsh-m",
        "```",
        "```dsh",
    ] {
        assert_eq!(
            transcript::unwrap_dsh_markdown_envelope(partial, false),
            "",
            "partial opening fence {partial:?} should be suppressed while streaming"
        );
    }
    // Non-dsh-md code fences pass through immediately even while streaming.
    assert_eq!(
        transcript::unwrap_dsh_markdown_envelope("```rust", false),
        "```rust"
    );
    // Trailing note after closing ~~~~ does not leak the outer closing fence.
    let with_trailing = "~~~~dsh-md\n正文内容\n~~~~\n（尾注）";
    assert_eq!(
        transcript::unwrap_dsh_markdown_envelope(with_trailing, true),
        "正文内容"
    );
}

#[test]
fn parse_assistant_unwraps_mixed_code_widget_and_merge_does_not_double_unwrap() {
    let Some(sel) = sel_lang("zh_CN").or_else(|| sel_lang("en")) else {
        return;
    };
    let el = El::app(std::process::id() as i32);
    let mk_leaf = |role: &str, id: &str, value: &str, desc: &str| Tree {
        node: Node {
            role: role.into(),
            id: id.into(),
            value: value.into(),
            desc: desc.into(),
            ..Default::default()
        },
        el: el.clone(),
        kids: vec![],
    };
    let mk_row = |kids: Vec<Tree>| Tree {
        node: Node {
            role: "AXRow".into(),
            ..Default::default()
        },
        el: el.clone(),
        kids: vec![Tree {
            node: Node {
                role: "AXCell".into(),
                ..Default::default()
            },
            el: el.clone(),
            kids: vec![Tree {
                node: Node {
                    role: "AXGroup".into(),
                    subrole: "AXHostingView".into(),
                    ..Default::default()
                },
                el: el.clone(),
                kids,
            }],
        }],
    };
    // Mixed prose + code-widget in the same assistant row unwraps the dsh-md widget cleanly.
    let mixed_rows = vec![mk_row(vec![
        mk_leaf("AXStaticText", "", "", "前置短句"),
        mk_leaf(
            "AXButton",
            "code-widget-1",
            "",
            "```dsh-md\n### 结果\n- 项 1\n```",
        ),
    ])];
    let parsed = transcript::parse_rows(&sel, &mixed_rows);
    let Row::Assistant(ref a) = parsed[0] else {
        panic!("expected Assistant row");
    };
    assert_eq!(a.markdown.as_deref(), Some("前置短句\n\n### 结果\n- 项 1"));

    // Merging an already-unwrapped row whose body starts with an example ```dsh-md fence
    // must NOT strip the inner example fence a second time.
    let doc_row = transcript::AssistantRow {
        markdown: Some("```dsh-md\n示例\n```".into()),
        finished: true,
        ..Default::default()
    };
    let merged = transcript::merge_assistant_rows([&doc_row]).unwrap();
    assert_eq!(merged.markdown.as_deref(), Some("```dsh-md\n示例\n```"));
}

#[test]
fn transcript_table_update_ignores_transient_none_parent() {
    let initial = El::app(std::process::id() as i32);
    let replacement = El::app(std::process::id() as i32);
    let mut slot = Some(initial);

    transcript::update_transcript_table_from_parent(&mut slot, None);
    assert!(
        slot.is_some(),
        "transient None parent must not clear an already-located transcript_table"
    );

    transcript::update_transcript_table_from_parent(&mut slot, Some(replacement));
    assert!(slot.is_some());
}

#[test]
fn usage_digit_extractors_handle_multi_number_and_hyphenated_strings() {
    assert_eq!(usage::extract_digits_u8("5 小时 18%"), Some(18));
    assert_eq!(usage::extract_digits_u8("5 小时 18 %"), Some(18));
    assert_eq!(usage::extract_digits_u8("18% used (5 hours)"), Some(18));
    assert_eq!(usage::extract_digits_u8("5 小时 18"), Some(18));
    assert_eq!(usage::extract_digits_u8("2026年 42"), Some(42));
    assert_eq!(usage::extract_digits_u8("已使用 100%"), Some(100));
    assert_eq!(usage::extract_digits_u8("no digits"), None);

    assert_eq!(usage::extract_digits_i64("100-200"), Some(100));
    assert_eq!(usage::extract_digits_i64("-42"), Some(-42));
    assert_eq!(usage::extract_digits_i64("-100-200"), Some(-100));
    assert_eq!(
        usage::extract_digits_i64("剩余点数：1,250-2,500"),
        Some(1250)
    );
    assert_eq!(usage::extract_digits_i64("---"), None);

    assert_eq!(
        usage::normalize_reset_text("重置时间：12月 1520:02"),
        "重置时间：12月15日 20:02"
    );
}

#[test]
fn strip_gemini_ax_span_markers_cleans_search_spans_without_touching_identifiers() {
    let leaked = concat!(
        "1. 先装入口（方便后续找插件）\n",
        "span_0span_1dsh-market（包名 dshmarket）：社区最常用的内置插件市场span_0span_1。\n",
        "span_4billion-context（ranxianglei/billion-context）：社区下载榜第一span_4。",
        "span_5它能对当前会话做上下文体检span_5。\n",
        "span_21span_22装第三方插件前注意两点span_21span_22。"
    );
    assert_eq!(
        transcript::strip_gemini_ax_span_markers(leaked, true),
        concat!(
            "1. 先装入口（方便后续找插件）\n",
            "dsh-market（包名 dshmarket）：社区最常用的内置插件市场。\n",
            "billion-context（ranxianglei/billion-context）：社区下载榜第一。",
            "它能对当前会话做上下文体检。\n",
            "装第三方插件前注意两点。"
        )
    );

    // Streaming partial sentence with opening span_12 before closing span_12 arrives.
    assert_eq!(
        transcript::strip_gemini_ax_span_markers("span_12dsh-vision-router：内置免费识图", false),
        "dsh-vision-router：内置免费识图"
    );

    // Legitimate identifiers containing `span_0` must NOT be stripped.
    let code = "let my_span_0 = colspan_0 + my_span_0;";
    assert_eq!(transcript::strip_gemini_ax_span_markers(code, true), code);
}

#[test]
fn parse_assistant_cleans_plain_ax_spans_detects_copy_btn_and_preserves_dsh_md_code() {
    let Some(sel) = sel_lang("zh_CN").or_else(|| sel_lang("en")) else {
        return;
    };
    let el = El::app(std::process::id() as i32);
    let mk_leaf = |role: &str, id: &str, value: &str, desc: &str| Tree {
        node: Node {
            role: role.into(),
            id: id.into(),
            value: value.into(),
            desc: desc.into(),
            ..Default::default()
        },
        el: el.clone(),
        kids: vec![],
    };
    let mk_row = |kids: Vec<Tree>| Tree {
        node: Node {
            role: "AXRow".into(),
            ..Default::default()
        },
        el: el.clone(),
        kids: vec![Tree {
            node: Node {
                role: "AXCell".into(),
                ..Default::default()
            },
            el: el.clone(),
            kids: vec![Tree {
                node: Node {
                    role: "AXGroup".into(),
                    subrole: "AXHostingView".into(),
                    ..Default::default()
                },
                el: el.clone(),
                kids,
            }],
        }],
    };

    // Plain rich-text row with leaked span_0 markers + action bar with Copy response button.
    let action_bar = Tree {
        node: Node {
            role: "AXGroup".into(),
            ..Default::default()
        },
        el: el.clone(),
        kids: vec![
            mk_leaf("AXButton", "thumb-up-1", "", "Good response"),
            mk_leaf("AXButton", "thumb-down-1", "", "Bad response"),
            mk_leaf("AXButton", "", "", "Copy response"),
        ],
    };
    let plain_rows = vec![mk_row(vec![
        mk_leaf("AXStaticText", "", "", "span_0span_1你好世界span_0span_1。"),
        action_bar,
    ])];
    let parsed = transcript::parse_rows(&sel, &plain_rows);
    let Row::Assistant(ref a) = parsed[0] else {
        panic!("expected Assistant row");
    };
    assert_eq!(a.markdown.as_deref(), Some("你好世界。"));
    assert!(!a.has_dsh_md_envelope);
    assert!(a.finished);
    assert!(a.copy_btn.is_some());

    // Explicit ~~~~dsh-md code widget sets has_dsh_md_envelope=true and preserves literal span_0.
    let dsh_md_rows = vec![mk_row(vec![mk_leaf(
        "AXButton",
        "code-widget-1",
        "",
        "```dsh-md\n示例 `span_0` 和 `span_0`\n```",
    )])];
    let parsed_md = transcript::parse_rows(&sel, &dsh_md_rows);
    let Row::Assistant(ref a_md) = parsed_md[0] else {
        panic!("expected Assistant row");
    };
    assert!(a_md.has_dsh_md_envelope);
    assert_eq!(a_md.markdown.as_deref(), Some("示例 `span_0` 和 `span_0`"));

    // Grounding Markdown link markers inside ~~~~dsh-md must be stripped outside code blocks.
    let grounded_md = concat!(
        "~~~~dsh-md\n",
        "[span_0](start_span)[span_1](start_span)根据 [OpenAI 官方文档](https://example.com) 说明，无法跳过[span_0](end_span)[span_1](end_span)：\n",
        "- **[span_2](start_span)桌面端登录**：强制验证[span_2](end_span)。\n",
        "保留行内代码 `[span_0](start_span)` 与代码块：\n",
        "```txt\n",
        "[span_3](start_span)literal[span_3](end_span)\n",
        "```\n",
        "~~~~"
    );
    let grounded_rows = vec![mk_row(vec![mk_leaf(
        "AXButton",
        "code-widget-2",
        "",
        grounded_md,
    )])];
    let parsed_grounded = transcript::parse_rows(&sel, &grounded_rows);
    let Row::Assistant(ref a_grounded) = parsed_grounded[0] else {
        panic!("expected Assistant row");
    };
    assert!(a_grounded.has_dsh_md_envelope);
    assert_eq!(
        a_grounded.markdown.as_deref(),
        Some(concat!(
            "根据 [OpenAI 官方文档](https://example.com) 说明，无法跳过：\n",
            "- **桌面端登录**：强制验证。\n",
            "保留行内代码 `[span_0](start_span)` 与代码块：\n",
            "```txt\n",
            "[span_3](start_span)literal[span_3](end_span)\n",
            "```"
        ))
    );

    // Streaming partial grounding link tail is suppressed until completed.
    assert_eq!(
        transcript::strip_gemini_grounding_span_links("正在回答[span_4](start_sp", false),
        "正在回答"
    );
    assert_eq!(
        transcript::strip_gemini_grounding_span_links("正在回答[span_4](end_", false),
        "正在回答"
    );
    // strip_gemini_ax_span_markers must not leave broken `[](start_span)` remnants.
    assert_eq!(
        transcript::strip_gemini_ax_span_markers(
            "[span_0](start_span)正文[span_0](end_span)",
            true
        ),
        "正文"
    );
}

#[test]
fn native_mcp_disclosure_is_separate_from_the_connector_heading() {
    let Some(sel) = sel_lang("zh_CN") else { return };
    let el = El::app(std::process::id() as i32);
    let leaf = |role: &str, id: &str, desc: &str, value: &str| Tree {
        node: Node {
            role: role.into(),
            id: id.into(),
            desc: desc.into(),
            value: value.into(),
            ..Default::default()
        },
        el: el.clone(),
        kids: vec![],
    };
    let mut card = leaf("AXGroup", "", "TestConnector", "");
    card.kids = vec![
        leaf("AXHeading", "", "TestConnector", ""),
        leaf("AXButton", "", "要允许 Gemini 使用“sample read”吗？", ""),
        leaf("AXStaticText", "", "", "• dsh sid: diag\n• dsh turn: abc"),
        leaf(
            "AXButton",
            "tab_stop_不允许",
            "不允许，键盘快捷键为 Escape",
            "",
        ),
        leaf(
            "AXButton",
            "tab_stop_允许一次",
            "允许一次，键盘快捷键为 Command Return",
            "",
        ),
        leaf("AXButton", "tab_stop_始终允许", "始终允许", ""),
    ];
    let parsed = parse_card(&sel, &card).unwrap();
    assert_eq!(parsed.title, "TestConnector");
    assert_eq!(parsed.tool_display.as_deref(), Some("sample read"));
    assert!(parsed.details.contains("dsh turn: abc"));
    assert_eq!(parsed.buttons.len(), 3);
    card.kids[1].node.desc = "Let Gemini use sample check?".into();
    assert_eq!(
        parse_card(&sel, &card).unwrap().tool_display.as_deref(),
        Some("sample check")
    );
    assert_ne!(parse_card(&sel, &card).unwrap().key(), parsed.key());
}

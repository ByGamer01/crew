//! Colours, icons and the small pieces every view draws with.

use gpui::prelude::*;
use gpui::{div, ease_in_out, px, rgb, svg, Animation, AnimationExt, SharedString};
use std::borrow::Cow;
use std::time::Duration;

/// Room the macOS traffic lights take when the app draws its own title bar.
#[cfg(target_os = "macos")]
pub const TITLE_INSET: f32 = 84.;
#[cfg(not(target_os = "macos"))]
pub const TITLE_INSET: f32 = 12.;

// ── palette ────────────────────────────────────────────────────────────────
pub const fn rgba(hex: u32, a: f32) -> gpui::Rgba {
    let mut color = hex_rgb(hex);
    color.a = a;
    color
}

pub const fn hex_rgb(hex: u32) -> gpui::Rgba {
    let bytes = hex.to_be_bytes();
    gpui::Rgba {
        r: bytes[1] as f32 / 255.0,
        g: bytes[2] as f32 / 255.0,
        b: bytes[3] as f32 / 255.0,
        a: 1.0,
    }
}

// A black canvas, surfaces one step above it, hairline white borders and one soft blue accent.
pub const CANVAS: gpui::Rgba = hex_rgb(0x000000);
pub const SURFACE: gpui::Rgba = hex_rgb(0x0a0a0a);
pub const RAISED: gpui::Rgba = hex_rgb(0x121316);
pub const SIDEBAR_BG: gpui::Rgba = hex_rgb(0x0b0b0b);
pub const SELECTED: gpui::Rgba = hex_rgb(0x1c1d20);
pub const BORDER: gpui::Rgba = rgba(0xffffff, 0.08);
pub const BORDER2: gpui::Rgba = rgba(0xffffff, 0.14);
pub const TEXT: gpui::Rgba = hex_rgb(0xf5f5f5);
pub const MUTED: gpui::Rgba = hex_rgb(0xa1a1a1);
pub const ACCENT_SOFT: gpui::Rgba = hex_rgb(0x7b93ff);
pub const ERROR: gpui::Rgba = hex_rgb(0xf87171);
pub const WARNING: gpui::Rgba = hex_rgb(0xfbbf24);
pub const GOOD: gpui::Rgba = hex_rgb(0x34d399);
pub const WHITE: gpui::Rgba = hex_rgb(0xffffff);
pub const CLEAR: gpui::Rgba = gpui::Rgba { r: 0.0, g: 0.0, b: 0.0, a: 0.0 };

pub fn member_color(name: &str) -> gpui::Rgba {
    let mut h: u32 = 0;
    for c in name.chars() {
        h = h.wrapping_mul(31).wrapping_add(c as u32);
    }
    let sector = (h % 360) as f32 / 60.0;
    let f = sector - sector.floor();
    let q = 1.0 - f;
    let (r, g, b) = match sector as u32 {
        0 => (1.0, f, 0.0),
        1 => (q, 1.0, 0.0),
        2 => (0.0, 1.0, f),
        3 => (0.0, q, 1.0),
        4 => (f, 0.0, 1.0),
        _ => (1.0, 0.0, q),
    };
    rgb(
        (((r * 160.0 + 40.0) as u32) << 16)
            | (((g * 130.0 + 55.0) as u32) << 8)
            | (b * 130.0 + 55.0) as u32,
    )
}


/// Lucide icons (desktop/icons, ISC licence), compiled into the binary.
pub struct Icons;

const ICONS: &[(&str, &str)] = &[
    ("arrow-left", include_str!("../icons/arrow-left.svg")),
    ("arrow-up", include_str!("../icons/arrow-up.svg")),
    ("check", include_str!("../icons/check.svg")),
    ("chevron-down", include_str!("../icons/chevron-down.svg")),
    ("chevron-right", include_str!("../icons/chevron-right.svg")),
    ("external-link", include_str!("../icons/external-link.svg")),
    ("folder", include_str!("../icons/folder.svg")),
    ("git-branch", include_str!("../icons/git-branch.svg")),
    ("panel-left", include_str!("../icons/panel-left.svg")),
    ("panel-right", include_str!("../icons/panel-right.svg")),
    ("search", include_str!("../icons/search.svg")),
    ("settings", include_str!("../icons/settings.svg")),
    ("shield", include_str!("../icons/shield.svg")),
    ("square", include_str!("../icons/square.svg")),
    ("square-pen", include_str!("../icons/square-pen.svg")),
    ("logo-claude", include_str!("../icons/logos/claude.svg")),
    ("logo-agy", include_str!("../icons/logos/agy.svg")),
    ("logo-codex", include_str!("../icons/logos/codex.svg")),
    ("logo-ollama", include_str!("../icons/logos/ollama.svg")),
    ("logo-openrouter", include_str!("../icons/logos/openrouter.svg")),
    ("logo-opencode", include_str!("../icons/logos/opencode.svg")),
    ("logo-hermes", include_str!("../icons/logos/hermes.svg")),
    ("logo-openclaw", include_str!("../icons/logos/openclaw.svg")),
    ("logo-gemini", include_str!("../icons/logos/gemini.svg")),
    ("logo-qwen", include_str!("../icons/logos/qwen.svg")),
    ("logo-mistral", include_str!("../icons/logos/mistral.svg")),
    ("logo-kimi", include_str!("../icons/logos/kimi.svg")),
    ("logo-copilot", include_str!("../icons/logos/copilot.svg")),
    ("logo-grok", include_str!("../icons/logos/grok.svg")),
    ("logo-goose", include_str!("../icons/logos/goose.svg")),
    ("logo-amp", include_str!("../icons/logos/amp.svg")),
];

impl gpui::AssetSource for Icons {
    fn load(&self, path: &str) -> gpui::Result<Option<Cow<'static, [u8]>>> {
        let name = path.trim_start_matches("icons/").trim_end_matches(".svg");
        Ok(ICONS.iter().find(|(n, _)| *n == name).map(|(_, svg)| Cow::Borrowed(svg.as_bytes())))
    }

    fn list(&self, _path: &str) -> gpui::Result<Vec<SharedString>> {
        Ok(ICONS.iter().map(|(n, _)| format!("icons/{n}.svg").into()).collect())
    }
}

pub fn icon(name: &'static str, size: f32, color: gpui::Rgba) -> gpui::Svg {
    svg().path(format!("icons/{name}.svg")).size(px(size)).flex_shrink_0().text_color(color)
}

/// The agent CLI's mark and colour. CLIs without a mark get their initial.
pub fn provider_mark(provider: &str) -> (Mark, gpui::Rgba) {
    let logo = |name: &'static str, color: u32| (Mark::Logo(name), hex_rgb(color));
    match provider {
        "claude" => logo("logo-claude", 0xd97757),
        "agy" => logo("logo-agy", 0x4f8ff7),
        "gemini" => logo("logo-gemini", 0x4f8ff7),
        "openrouter" => logo("logo-openrouter", 0x8b8ef7),
        "openclaw" => logo("logo-openclaw", 0xff6b5e),
        "qwen" => logo("logo-qwen", 0x8b7cf6),
        "mistral" => logo("logo-mistral", 0xfa520f),
        "amp" => logo("logo-amp", 0xf5634a),
        "codex" => logo("logo-codex", 0xe5e5e5),
        "ollama" => logo("logo-ollama", 0xe5e5e5),
        "opencode" => logo("logo-opencode", 0xe5e5e5),
        "hermes" => logo("logo-hermes", 0xe5e5e5),
        "kimi" => logo("logo-kimi", 0xe5e5e5),
        "copilot" => logo("logo-copilot", 0xe5e5e5),
        "grok" => logo("logo-grok", 0xe5e5e5),
        "goose" => logo("logo-goose", 0xe5e5e5),
        _ => (Mark::Initial(initial(provider)), member_color(provider)),
    }
}

/// A provider's logo from desktop/icons/logos, or an initial for CLIs without one.
pub enum Mark {
    Logo(&'static str),
    Initial(String),
}

fn initial(name: &str) -> String {
    name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default()
}

pub fn avatar(name: &str, provider: &str, size: f32) -> gpui::AnyElement {
    let (mark, color) = if provider.is_empty() || provider == "custom" {
        (Mark::Initial(initial(name)), member_color(name))
    } else {
        provider_mark(provider)
    };
    let logo = matches!(mark, Mark::Logo(_));
    div()
        .size(px(size))
        .flex_shrink_0()
        // A logo stands on its own; only an initial needs a tile to read as an avatar.
        .when(!logo, |el| el.rounded_md().bg(RAISED).border_1().border_color(BORDER))
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(size * 0.55))
        .text_color(color)
        .map(|el| match mark {
            Mark::Logo(logo) => el.child(icon(logo, size * 0.85, color)),
            Mark::Initial(letter) => el.child(letter),
        })
        .into_any_element()
}

/// The blinking caret for the hand-rolled text fields. GPUI ships no input
/// widget, so the caret is a thin quad that toggles opacity every cycle.
/// It only shows while the field is focused, like a native caret.
/// `size` is the field's text size: the caret takes the same line box and centres in it, so it lines up with the text.
pub fn caret(focused: bool, id: impl Into<gpui::ElementId>, size: f32) -> gpui::AnyElement {
    if !focused {
        return div().into_any_element();
    }
    let quad = div()
        .w(px(1.5))
        .h(px(size + 2.))
        .bg(TEXT)
        .with_animation(
            id,
            Animation::new(Duration::from_millis(1100))
                .repeat()
                .with_easing(ease_in_out)
                .with_steps(2),
            |el, progress| el.opacity(if progress < 0.5 { 1.0 } else { 0.0 }),
        );
    // A zero-width character gives the wrapper the text's own line height.
    div().text_size(px(size)).flex().items_center().child("\u{200B}").child(quad).into_any_element()
}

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
    ("external-link", include_str!("../icons/external-link.svg")),
    ("folder", include_str!("../icons/folder.svg")),
    ("git-branch", include_str!("../icons/git-branch.svg")),
    ("panel-left", include_str!("../icons/panel-left.svg")),
    ("panel-right", include_str!("../icons/panel-right.svg")),
    ("search", include_str!("../icons/search.svg")),
    ("settings", include_str!("../icons/settings.svg")),
    ("shield", include_str!("../icons/shield.svg")),
    ("square-pen", include_str!("../icons/square-pen.svg")),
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

/// The agent CLI's mark and colour, so each AI is recognisable at a glance.
/// The agent CLI's mark and colour. CLIs without a mark get their initial.
pub fn provider_mark(provider: &str) -> (String, gpui::Rgba) {
    let known = match provider {
        "claude" => Some(("✳", 0xd97757)),
        "agy" | "gemini" => Some(("▲", 0x4f8ff7)),
        "codex" => Some(("◎", 0xe5e5e5)),
        "ollama" => Some(("◉", 0xb4b4b4)),
        _ => None,
    };
    match known {
        Some((mark, color)) => (mark.to_string(), hex_rgb(color)),
        None => (provider.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default(), member_color(provider)),
    }
}

pub fn avatar(name: &str, provider: &str, size: f32) -> gpui::AnyElement {
    let (mark, color) = if provider.is_empty() || provider == "custom" {
        (name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default(), member_color(name))
    } else {
        provider_mark(provider)
    };
    div()
        .size(px(size))
        .flex_shrink_0()
        .rounded_md()
        .bg(RAISED)
        .border_1()
        .border_color(BORDER)
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(size * 0.55))
        .text_color(color)
        .child(mark)
        .into_any_element()
}

/// The blinking caret for the hand-rolled text fields. GPUI ships no input
/// widget, so the caret is a thin quad that toggles opacity every cycle.
/// It only shows while the field is focused, like a native caret.
pub fn caret(focused: bool, id: impl Into<gpui::ElementId>) -> gpui::AnyElement {
    if !focused {
        return div().into_any_element();
    }
    div()
        .w(px(1.5))
        .h(px(15.))
        .bg(TEXT)
        .with_animation(
            id,
            Animation::new(Duration::from_millis(1100))
                .repeat()
                .with_easing(ease_in_out)
                .with_steps(2),
            |el, progress| el.opacity(if progress < 0.5 { 1.0 } else { 0.0 }),
        )
        .into_any_element()
}

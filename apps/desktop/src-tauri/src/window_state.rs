//! 主窗口状态持久化（默认最大化 + 记住用户上次退出时的窗口状态）。
//!
//! 本模块只放纯逻辑：状态文件的解析与「在可见显示器范围内」的落位计算，
//! 不依赖 Tauri，便于单元测试。真正的读写与窗口 API 调用在 lib.rs 里。
//!
//! 状态文件位置：`<appDataDir>/window-state.json`。

use serde::{Deserialize, Serialize};

pub const WINDOW_STATE_VERSION: u32 = 1;
/// 首次启动（或状态文件不可用）时的默认尺寸，与 tauri.conf.json 保持一致。
pub const DEFAULT_WINDOW_SIZE: (u32, u32) = (1200, 800);
/// 与 tauri.conf.json 的 minWidth / minHeight 保持一致。
pub const MIN_WINDOW_SIZE: (u32, u32) = (900, 600);

/// 一个显示器的物理像素矩形 + DPI 缩放。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
}

/// 落盘后的窗口状态。所有几何字段都是物理像素。
/// 最大化/全屏退出时不会写入当时的外框（那是屏幕尺寸），而是保留上一次普通窗口的边界。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWindowState {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub maximized: bool,
    #[serde(default)]
    pub fullscreen: bool,
    #[serde(default)]
    pub x: Option<i32>,
    #[serde(default)]
    pub y: Option<i32>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default)]
    pub scale_factor: Option<f64>,
}

impl SavedWindowState {
    pub fn new(maximized: bool, fullscreen: bool) -> Self {
        Self {
            version: WINDOW_STATE_VERSION,
            maximized,
            fullscreen,
            ..Default::default()
        }
    }

    pub fn with_bounds(
        mut self,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
        scale_factor: f64,
    ) -> Self {
        self.x = Some(x);
        self.y = Some(y);
        self.width = Some(width);
        self.height = Some(height);
        self.scale_factor = Some(scale_factor);
        self
    }
}

/// 本次启动要把主窗口摆到哪儿。
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Placement {
    /// 最大化（占满可用工作区，保留标题栏/任务栏）——首次启动的默认行为。
    Maximized,
    /// 用户上次是真全屏，恢复全屏。
    Fullscreen,
    /// 普通窗口：物理像素的位置与尺寸，已保证落在某个可见显示器内。
    Window {
        x: i32,
        y: i32,
        width: u32,
        height: u32,
    },
}

/// 解析状态文件。任何损坏（非法 JSON、字段类型不对）都返回 None，由调用方回退到默认最大化。
pub fn parse_state(text: &str) -> Option<SavedWindowState> {
    let state: SavedWindowState = serde_json::from_str(text).ok()?;
    // 尺寸/缩放因子明显非法时整份状态视为不可信，避免把 0 宽或 NaN 带到窗口 API。
    if let Some(width) = state.width {
        if width == 0 {
            return None;
        }
    }
    if let Some(height) = state.height {
        if height == 0 {
            return None;
        }
    }
    if let Some(scale) = state.scale_factor {
        if !scale.is_finite() || scale <= 0.0 {
            return None;
        }
    }
    Some(state)
}

pub fn serialize_state(state: &SavedWindowState) -> String {
    serde_json::to_string_pretty(state).unwrap_or_default()
}

fn monitor_rect(monitor: &MonitorInfo) -> (i64, i64, i64, i64) {
    (
        monitor.x as i64,
        monitor.y as i64,
        monitor.x as i64 + monitor.width as i64,
        monitor.y as i64 + monitor.height as i64,
    )
}

/// 两个矩形（左、上、右、下）的重叠面积，完全不重叠时为 0。
fn overlap_area(a: (i64, i64, i64, i64), b: (i64, i64, i64, i64)) -> i64 {
    let width = a.2.min(b.2) - a.0.max(b.0);
    let height = a.3.min(b.3) - a.1.max(b.1);
    if width <= 0 || height <= 0 {
        0
    } else {
        width.saturating_mul(height)
    }
}

fn valid_scale(scale: f64) -> Option<f64> {
    if scale.is_finite() && (0.1..=8.0).contains(&scale) {
        Some(scale)
    } else {
        None
    }
}

/// 决定主窗口的落位：
/// - 没有状态 / 状态里没有可用边界 → 默认最大化
/// - 全屏标记 > 最大化标记 > 普通边界
/// - 普通边界按重叠面积挑选显示器，尺寸与位置 clamp 回该显示器；完全离屏则在该显示器居中 + 默认尺寸
pub fn resolve_placement(
    saved: Option<&SavedWindowState>,
    monitors: &[MonitorInfo],
    default_size: (u32, u32),
    min_size: (u32, u32),
) -> Placement {
    let Some(saved) = saved else {
        return Placement::Maximized;
    };
    if saved.fullscreen {
        return Placement::Fullscreen;
    }
    if saved.maximized {
        return Placement::Maximized;
    }
    match saved_bounds(saved, monitors, default_size, min_size) {
        Some((x, y, width, height)) => Placement::Window {
            x,
            y,
            width,
            height,
        },
        None => Placement::Maximized,
    }
}

/// 忽略最大化/全屏标记，只算普通窗口的边界。
/// 用于最大化/全屏启动时先把普通边界铺好，用户取消最大化后能回到上次的尺寸。
pub fn resolve_normal_bounds(
    saved: Option<&SavedWindowState>,
    monitors: &[MonitorInfo],
    default_size: (u32, u32),
    min_size: (u32, u32),
) -> Option<(i32, i32, u32, u32)> {
    saved_bounds(saved?, monitors, default_size, min_size)
}

fn saved_bounds(
    saved: &SavedWindowState,
    monitors: &[MonitorInfo],
    default_size: (u32, u32),
    min_size: (u32, u32),
) -> Option<(i32, i32, u32, u32)> {
    let (Some(x), Some(y), Some(width), Some(height)) =
        (saved.x, saved.y, saved.width, saved.height)
    else {
        return None;
    };
    if width == 0 || height == 0 {
        return None;
    }
    let Some(primary) = monitors.first() else {
        // 拿不到显示器信息时不做几何恢复，直接按默认最大化处理。
        return None;
    };

    let rect = (
        x as i64,
        y as i64,
        x as i64 + width as i64,
        y as i64 + height as i64,
    );
    let best = monitors
        .iter()
        .max_by_key(|monitor| overlap_area(rect, monitor_rect(monitor)))
        .unwrap_or(primary);
    let overlapped = overlap_area(rect, monitor_rect(best));

    let (target, centered, base_size) = if overlapped == 0 {
        // 原位置已经完全不在任何显示器上（显示器被拔掉 / 分辨率变化）：回到主屏居中。
        (primary, true, default_size)
    } else {
        (best, false, (width, height))
    };

    let target_scale = valid_scale(target.scale_factor).unwrap_or(1.0);
    // 保存时用的是旧缩放比下的物理像素，换到不同 DPI 的显示器时先还原逻辑尺寸再换算。
    let (mut w, mut h) = match valid_scale(saved.scale_factor.unwrap_or(0.0)) {
        Some(saved_scale) if (saved_scale - target_scale).abs() > 0.001 => (
            base_size.0 as f64 / saved_scale * target_scale,
            base_size.1 as f64 / saved_scale * target_scale,
        ),
        _ => (base_size.0 as f64, base_size.1 as f64),
    };

    let max_w = target.width as f64;
    let max_h = target.height as f64;
    w = w.min(max_w).max(min_size.0 as f64).min(max_w);
    h = h.min(max_h).max(min_size.1 as f64).min(max_h);

    let (min_x, min_y) = (target.x as f64, target.y as f64);
    let max_x = min_x + (max_w - w).max(0.0);
    let max_y = min_y + (max_h - h).max(0.0);
    let (fx, fy) = if centered {
        (
            min_x + (max_w - w).max(0.0) / 2.0,
            min_y + (max_h - h).max(0.0) / 2.0,
        )
    } else {
        (
            (x as f64).clamp(min_x, max_x),
            (y as f64).clamp(min_y, max_y),
        )
    };

    Some((
        fx.round() as i32,
        fy.round() as i32,
        w.round().max(1.0) as u32,
        h.round().max(1.0) as u32,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(x: i32, y: i32, width: u32, height: u32, scale_factor: f64) -> MonitorInfo {
        MonitorInfo {
            x,
            y,
            width,
            height,
            scale_factor,
        }
    }

    fn single() -> Vec<MonitorInfo> {
        vec![monitor(0, 0, 1920, 1080, 2.0)]
    }

    #[test]
    fn missing_state_defaults_to_maximized() {
        assert_eq!(
            resolve_placement(None, &single(), DEFAULT_WINDOW_SIZE, MIN_WINDOW_SIZE),
            Placement::Maximized
        );
    }

    #[test]
    fn corrupt_state_file_falls_back_to_maximized() {
        assert!(parse_state("not json at all").is_none());
        assert!(parse_state("{ \"maximized\": ").is_none());
        assert!(
            parse_state("{\"width\": 1200}").is_some(),
            "缺省字段应视为合法"
        );
        // 尺寸为 0 / 缩放非法：整份状态不可信
        assert!(parse_state("{\"x\":0,\"y\":0,\"width\":0,\"height\":800}").is_none());
        assert!(parse_state("{\"width\":1200,\"height\":800,\"scaleFactor\":0}").is_none());
    }

    #[test]
    fn state_without_bounds_defaults_to_maximized() {
        let saved = SavedWindowState::new(false, false);
        assert_eq!(
            resolve_placement(
                Some(&saved),
                &single(),
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Placement::Maximized
        );
    }

    #[test]
    fn fullscreen_flag_wins_over_everything() {
        let saved = SavedWindowState::new(true, true).with_bounds(100, 100, 1200, 800, 2.0);
        assert_eq!(
            resolve_placement(
                Some(&saved),
                &single(),
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Placement::Fullscreen
        );
    }

    #[test]
    fn maximized_flag_wins_over_bounds() {
        let saved = SavedWindowState::new(true, false).with_bounds(100, 100, 1200, 800, 2.0);
        assert_eq!(
            resolve_placement(
                Some(&saved),
                &single(),
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Placement::Maximized
        );
    }

    #[test]
    fn normal_bounds_are_restored_as_saved() {
        let saved = SavedWindowState::new(false, false).with_bounds(200, 150, 1600, 900, 2.0);
        assert_eq!(
            resolve_placement(
                Some(&saved),
                &single(),
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Placement::Window {
                x: 200,
                y: 150,
                width: 1600,
                height: 900
            }
        );
    }

    #[test]
    fn offscreen_position_is_clamped_into_the_monitor() {
        // 位置严重越界但仍有重叠 → 拉回显示器内
        let saved = SavedWindowState::new(false, false).with_bounds(1900, 1000, 1200, 800, 2.0);
        assert_eq!(
            resolve_placement(
                Some(&saved),
                &single(),
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Placement::Window {
                x: 720,
                y: 280,
                width: 1200,
                height: 800
            }
        );
    }

    #[test]
    fn fully_offscreen_bounds_center_default_size_on_primary() {
        // 副屏被拔掉后，保存的位置完全落在画面外 → 回主屏居中 + 默认尺寸
        let monitors = vec![
            monitor(0, 0, 1920, 1080, 2.0),
            monitor(1920, 0, 2560, 1440, 2.0),
        ];
        let saved = SavedWindowState::new(false, false).with_bounds(2100, 200, 1200, 800, 2.0);
        let placement = resolve_placement(
            Some(&saved),
            &monitors[..1],
            DEFAULT_WINDOW_SIZE,
            MIN_WINDOW_SIZE,
        );
        assert_eq!(
            placement,
            Placement::Window {
                x: 360,
                y: 140,
                width: 1200,
                height: 800
            }
        );
    }

    #[test]
    fn picks_the_monitor_with_the_largest_overlap() {
        let monitors = vec![
            monitor(0, 0, 1920, 1080, 2.0),
            monitor(1920, 0, 2560, 1440, 2.0),
        ];
        let saved = SavedWindowState::new(false, false).with_bounds(2000, 100, 1200, 800, 2.0);
        assert_eq!(
            resolve_placement(
                Some(&saved),
                &monitors,
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Placement::Window {
                x: 2000,
                y: 100,
                width: 1200,
                height: 800
            }
        );
    }

    #[test]
    fn oversized_window_is_shrunk_to_the_monitor() {
        // 从小屏换到大屏再换回来：保存的尺寸比当前显示器还大 → 收到显示器大小
        let saved = SavedWindowState::new(false, false).with_bounds(0, 0, 3000, 2000, 2.0);
        assert_eq!(
            resolve_placement(
                Some(&saved),
                &single(),
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Placement::Window {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080
            }
        );
    }

    #[test]
    fn scale_factor_change_converts_physical_size() {
        // 2x(Retina) 下保存的 2400x1600 物理像素（逻辑 1200x800），在 1x 显示器上应还原成相同视觉大小
        let monitors = vec![monitor(0, 0, 3840, 2160, 1.0)];
        let saved = SavedWindowState::new(false, false).with_bounds(100, 100, 2400, 1600, 2.0);
        assert_eq!(
            resolve_placement(
                Some(&saved),
                &monitors,
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Placement::Window {
                x: 100,
                y: 100,
                width: 1200,
                height: 800
            }
        );
    }

    #[test]
    fn min_size_is_respected_but_never_exceeds_the_monitor() {
        let monitors = vec![monitor(0, 0, 800, 500, 1.0)];
        let saved = SavedWindowState::new(false, false).with_bounds(0, 0, 400, 300, 1.0);
        assert_eq!(
            resolve_placement(
                Some(&saved),
                &monitors,
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Placement::Window {
                x: 0,
                y: 0,
                width: 800,
                height: 500
            }
        );
    }

    #[test]
    fn no_monitor_info_defaults_to_maximized() {
        let saved = SavedWindowState::new(false, false).with_bounds(100, 100, 1200, 800, 2.0);
        assert_eq!(
            resolve_placement(Some(&saved), &[], DEFAULT_WINDOW_SIZE, MIN_WINDOW_SIZE),
            Placement::Maximized
        );
    }

    #[test]
    fn normal_bounds_ignore_maximized_and_fullscreen_flags() {
        let saved = SavedWindowState::new(true, true).with_bounds(120, 90, 1400, 860, 2.0);
        assert_eq!(
            resolve_normal_bounds(
                Some(&saved),
                &single(),
                DEFAULT_WINDOW_SIZE,
                MIN_WINDOW_SIZE
            ),
            Some((120, 90, 1400, 860))
        );
        assert_eq!(
            resolve_normal_bounds(None, &single(), DEFAULT_WINDOW_SIZE, MIN_WINDOW_SIZE),
            None
        );
    }

    #[test]
    fn state_round_trips_through_json() {
        let saved = SavedWindowState::new(false, false).with_bounds(-800, 40, 1440, 900, 1.5);
        let text = serialize_state(&saved);
        assert_eq!(parse_state(&text).unwrap(), saved);
        assert!(text.contains("\"scaleFactor\": 1.5"));
    }
}

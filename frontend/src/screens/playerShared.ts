import type { LivePlatform } from "@/api";

/**
 * 播放页模块级常量与纯函数。
 *
 * 从 PlayerPage.tsx 原样抽出，方便 PlayerStage / PlayerTile 共享；
 * 阶段 1 只做位置迁移，签名与取值一个字都没改。
 */

export const MAX_MESSAGES = 300;
/** 弹幕缓冲刷新间隔：约 8Hz，既跟得上又不让每条消息都触发一次渲染 */
export const MESSAGE_FLUSH_MS = 120;
/** 全屏下鼠标静止多久后自动隐藏悬浮的控制栏 / 主播信息 */
export const CHROME_IDLE_MS = 2800;

/**
 * 弹幕接口里带平台原生颜色的平台。
 *
 * 对应 Go 侧 internal/platforms/{douyu,huya,bilibili}/danmaku.go 里的颜色解析；
 * 抖音的聊天弹幕不返回颜色（恒为白色），所以不显示"彩色弹幕"开关。
 */
export const COLORFUL_DANMU_PLATFORMS: readonly LivePlatform[] = [
  "douyu",
  "huya",
  "bilibili",
];

export function parsePlatform(raw: string | null): LivePlatform {
  switch (raw) {
    case "huya":
    case "douyin":
    case "bilibili":
    case "douyu":
      return raw;
    default:
      return "douyu";
  }
}

export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  return (
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    el.isContentEditable ||
    el.getAttribute("role") === "textbox"
  );
}

/**
 * 是否有弹层正在打开（对话框 / 下拉菜单 / 右键菜单）。
 *
 * Escape 必须先交给弹层关闭自己，不能直接退出全屏或返回列表。
 * 玩家控制条里的弹层把自己的 Esc 监听改成了捕获阶段，
 * 所以这里直接 return 后，它们仍然能收到这一次按键。
 *
 * 阶段 5：分屏时传入聚焦格根节点，内联的 `role="menu"` 下拉只认聚焦格，
 * 避免 A 格开着的菜单挡住 B 格的 Esc。但 `role="dialog"` 弹层由
 * DanmuSettingsControl / DanmuBlockControl 用 createPortal 挂到
 * document.body（全屏时挂 document.fullscreenElement），不在任何格子子树内，
 * 必须全局查 —— 否则 Esc 会在弹层还开着时直接退出全屏 / 返回列表。
 * 单格模式不传 root（或传 document），行为与改前完全一致。
 */
export function hasOpenOverlay(root?: ParentNode | null): boolean {
  const dialog = document.querySelector('[role="dialog"]');
  if (dialog) return true;
  const scope: ParentNode = root ?? document;
  return Boolean(scope.querySelector('[role="menu"], [class*="menuBackdrop"]'));
}

export const SHORTCUTS: Array<[string, string]> = [
  ["Space / K", "播放 / 暂停"],
  ["F", "进入 / 退出全屏"],
  ["M", "静音 / 取消静音"],
  ["Esc", "退出全屏，或返回上一页"],
  ["?", "打开 / 关闭本说明"],
];

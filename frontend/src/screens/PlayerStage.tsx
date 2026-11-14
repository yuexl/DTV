import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { LivePlatform } from "@/api";
import { Modal } from "@/components/ui/Modal";
import {
  DEFAULT_PANEL_WIDTH,
  PANEL_WIDTH_MAX,
  PANEL_WIDTH_MIN,
} from "@/features/player/DanmuPanel";
import { useDanmuBlock } from "@/features/player/useDanmuBlock";
import { useDanmuPreferences } from "@/features/player/useDanmuPreferences";
import { cn } from "@/lib/cn";
import { platformHomePath } from "@/lib/navigation";
import { loadJSON, loadRaw, saveJSON, saveRaw, STORAGE_KEYS } from "@/lib/storage";
import {
  exitWindowFullscreen,
  isWindowFullscreen,
  onWindowFullscreenChange,
} from "@/lib/window";
import { BILIBILI_AUTH_EVENT } from "@/state/BilibiliAuthProvider";
import { DOUYU_AUTH_EVENT } from "@/state/DouyuAuthProvider";
import { usePlayerUi } from "@/state/PlayerUiProvider";
import styles from "./PlayerPage.module.css";
import { PlayerTile } from "./PlayerTile";
import { CHROME_IDLE_MS, SHORTCUTS, hasOpenOverlay, isTypingTarget } from "./playerShared";
import {
  PlayerStageContext,
  type PlayerStageContextValue,
  type TileDescriptor,
  type TileHandle,
} from "./playerStageContext";

interface PlayerStageProps {
  /** 当前要渲染的格子列表；阶段 1 的 `/player` 永远只有 1 个 */
  tiles: TileDescriptor[];
  /** 当前聚焦格（键盘 / 全屏 / PiP 的作用对象） */
  focusedTileId: string;
  /** 返回列表时用的平台（深链接进入播放页时没有上一页可退） */
  backPlatform: LivePlatform;
  /** 分屏嵌入模式（阶段 2 起）；单格 `/player` 默认 false，行为零变化 */
  embedded?: boolean;
  /** 分屏：点击格子时把焦点切过去（阶段 3） */
  onFocusTile?: (tileId: string) => void;
  /** 分屏：关闭某一格（阶段 3） */
  onCloseTile?: (tileId: string) => void;
  /** 分屏：追加到 .playerBody 的网格布局类（由 SplitViewPage 提供） */
  bodyClassName?: string;
  /** 阶段 7：最大化显示的格子（由 SplitScreenProvider 提供） */
  maximizedTileId?: string | null;
}

/**
 * 播放页的全局编排器。
 *
 * 阶段 1 从 PlayerPage.tsx 抽出「同一时刻只能有一份」的东西：
 * usePlayerUi、chrome 自动隐藏、登录态 / 网络恢复 / 全屏 / 快捷键监听、
 * 弹幕面板开关与宽度、快捷键弹窗、无障碍标题、以及 `.page` 外壳。
 * 每个 per-room 的 `<PlayerTile>` 把句柄注册进 registry，单一 keydown
 * 监听据此把动作分发给聚焦格 —— 全应用始终只有一套全局监听。
 */
export function PlayerStage({
  tiles,
  focusedTileId,
  backPlatform,
  embedded = false,
  onFocusTile,
  onCloseTile,
  bodyClassName,
  maximizedTileId,
}: PlayerStageProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const {
    nativeFullscreen,
    cssFullscreen,
    setNativeFullscreen,
    setCssFullscreen,
    isFullscreen,
  } = usePlayerUi();

  /* ---------------------------------------------------- 全局 UI 状态 */
  const [chromeHidden, setChromeHidden] = useState(false);
  const [chromeHover, setChromeHover] = useState(false);
  const chromeIdleTimer = useRef<number | null>(null);
  const [danmuPanelOpen, setDanmuPanelOpen] = useState<boolean>(
    () => !loadJSON<boolean>(STORAGE_KEYS.danmuPanelCollapsed, false),
  );
  const [panelWidth, setPanelWidth] = useState<number>(() => {
    const raw = Number(loadRaw(STORAGE_KEYS.danmuPanelWidth, String(DEFAULT_PANEL_WIDTH)));
    return Number.isFinite(raw)
      ? Math.min(PANEL_WIDTH_MAX, Math.max(PANEL_WIDTH_MIN, raw))
      : DEFAULT_PANEL_WIDTH;
  });
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [stageTitle, setStageTitle] = useState("直播间");

  /** 登录态变化 / 网络恢复：原来各是 PlayerPage 里一个 window 监听，
   *  现在广播给所有 tile（阶段 1 只有 1 个，行为完全一致）。 */
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [onlineEpoch, setOnlineEpoch] = useState(0);

  /** 最近一次退出全屏的时间（Esc 可能先被浏览器/原生窗口消费，避免同一次按键又触发返回） */
  const lastFullscreenExitRef = useRef(0);

  /* 弹幕偏好与屏蔽词是 localStorage 全局设置，只保留一份实例 */
  const danmuPreferences = useDanmuPreferences();
  const danmuBlock = useDanmuBlock();

  /* ------------------------------------------------ tile 注册表 */
  const registryRef = useRef<Map<string, TileHandle>>(new Map());
  const registerTile = useCallback((tileId: string, handle: TileHandle) => {
    registryRef.current.set(tileId, handle);
  }, []);
  const unregisterTile = useCallback((tileId: string) => {
    registryRef.current.delete(tileId);
  }, []);
  /** 读 ref 而非快照，保证全屏切换 / 快捷键永远作用到当前聚焦格 */
  const focusedTileIdRef = useRef(focusedTileId);
  focusedTileIdRef.current = focusedTileId;

  /* 阶段 5：焦点切换时，DOM 全屏与 PiP 都是文档级单例，
   * 旧格占着会让新格的 F / PiP 动作失效。切焦点就收掉不属于新格的那一个。
   * 单格模式 focusedTileId 恒定，prevFocusedRef 与它始终相等，effect 不动作。 */
  const prevFocusedRef = useRef(focusedTileId);
  useEffect(() => {
    const prev = prevFocusedRef.current;
    prevFocusedRef.current = focusedTileId;
    if (prev === focusedTileId || !embedded) return;
    const newStage = registryRef.current.get(focusedTileId)?.stageRef.current ?? null;
    const fullscreenEl = document.fullscreenElement;
    if (fullscreenEl && fullscreenEl !== newStage) {
      void document.exitFullscreen().catch(() => undefined);
      setCssFullscreen(false);
      setNativeFullscreen(false);
    }
    const pipEl = document.pictureInPictureElement;
    if (pipEl && !newStage?.contains(pipEl) && typeof document.exitPictureInPicture === "function") {
      void document.exitPictureInPicture().catch(() => undefined);
    }
  }, [focusedTileId, embedded, setCssFullscreen, setNativeFullscreen]);

  /* ------------------------------------------- 悬浮 chrome 的自动隐藏
   * 所有模式统一：鼠标静止 CHROME_IDLE_MS 后淡出，移动鼠标或悬停在 chrome 上
   * 立即恢复。窗口模式 / 单播放器 / 分屏都走同一套计时器（chromeHidden 是
   * PlayerStage 的全局状态，广播给所有格子），不再对窗口模式保持常显。 */
  useEffect(() => {
    const clearTimer = () => {
      if (chromeIdleTimer.current != null) {
        window.clearTimeout(chromeIdleTimer.current);
        chromeIdleTimer.current = null;
      }
    };
    if (chromeHover) {
      clearTimer();
      setChromeHidden(false);
      return clearTimer;
    }
    const arm = () => {
      clearTimer();
      chromeIdleTimer.current = window.setTimeout(() => {
        chromeIdleTimer.current = null;
        setChromeHidden(true);
      }, CHROME_IDLE_MS);
    };
    const onMove = () => {
      setChromeHidden(false);
      arm();
    };
    window.addEventListener("mousemove", onMove, { passive: true });
    arm();
    return () => {
      window.removeEventListener("mousemove", onMove);
      clearTimer();
    };
  }, [chromeHover]);

  useEffect(() => {
    saveJSON(STORAGE_KEYS.danmuPanelCollapsed, !danmuPanelOpen);
  }, [danmuPanelOpen]);

  useEffect(() => {
    saveRaw(STORAGE_KEYS.danmuPanelWidth, String(panelWidth));
  }, [panelWidth]);

  /* B 站 / 斗鱼登录、退出后重新取流：登录态会改变服务端下发的清晰度档位。 */
  useEffect(() => {
    const onAuthChanged = () => setReloadEpoch((epoch) => epoch + 1);
    window.addEventListener(DOUYU_AUTH_EVENT, onAuthChanged);
    window.addEventListener(BILIBILI_AUTH_EVENT, onAuthChanged);
    return () => {
      window.removeEventListener(DOUYU_AUTH_EVENT, onAuthChanged);
      window.removeEventListener(BILIBILI_AUTH_EVENT, onAuthChanged);
    };
  }, []);

  /** 网络恢复（系统从离线变在线）时不用等退避，立刻重试 */
  useEffect(() => {
    const onOnline = () => setOnlineEpoch((epoch) => epoch + 1);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);

  /* ------------------------------------------------------------- 全屏同步 */
  /** 上一次同步到的原生 / DOM 全屏状态（用于识别"刚刚退出全屏"） */
  const wasFullscreenRef = useRef(false);
  const syncFullscreenState = useCallback(async () => {
    const windowFull = await isWindowFullscreen();
    const next = Boolean(document.fullscreenElement) || windowFull;
    if (wasFullscreenRef.current && !next) {
      // 浏览器 / 系统自己处理的 Esc 也会走到这里：记下退出时间，
      // 避免紧接着的同一次按键又被解释成"返回上一页"。
      lastFullscreenExitRef.current = Date.now();
    }
    wasFullscreenRef.current = next;
    setNativeFullscreen(next);
  }, [setNativeFullscreen]);

  /**
   * 统一退出所有全屏形态：DOM 全屏、样式全屏（窗口全屏）、Wails 原生窗口全屏。
   *
   * Esc 在 WebView2 里可能先被浏览器 / 原生窗口消费掉，fullscreenchange 与
   * 原生事件的到达顺序并不可靠。只靠事件回写 React 状态时，会出现
   * "窗口已经退出全屏、界面仍停在全屏布局"的假象（侧栏/顶栏不恢复）。
   * 所以这里先把三个状态一起落地为 false，再调用原生退出接口。
   */
  const exitPlayerFullscreen = useCallback(async () => {
    lastFullscreenExitRef.current = Date.now();
    setCssFullscreen(false);
    setNativeFullscreen(false);

    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        /* 已经退出，或当前没有可退出的全屏元素 */
      }
    }

    try {
      if (await isWindowFullscreen()) await exitWindowFullscreen();
    } catch {
      /* 窗口已经恢复正常，忽略 */
    }
  }, [setCssFullscreen, setNativeFullscreen]);

  useEffect(() => {
    void syncFullscreenState();
    const onFsChange = () => void syncFullscreenState();
    document.addEventListener("fullscreenchange", onFsChange);
    // 原生窗口全屏（Wails）没有 fullscreenchange 事件，靠原生事件 + 尺寸变化同步
    window.addEventListener("resize", onFsChange);
    const offWindowFullscreen = onWindowFullscreenChange(onFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      window.removeEventListener("resize", onFsChange);
      offWindowFullscreen();
      // 离开播放页（切房间 / 返回列表）时把全屏一并收掉，
      // 避免下一间房挂载后窗口仍停在上一间房的全屏布局里。
      setNativeFullscreen(false);
      setCssFullscreen(false);
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined);
      }
      void isWindowFullscreen().then((fullscreen) => {
        if (fullscreen) void exitWindowFullscreen();
      });
    };
  }, [setCssFullscreen, setNativeFullscreen, syncFullscreenState]);

  /** 对聚焦格的 stage 请求 DOM 全屏（原来读 PlayerPage 的 stageRef）。 */
  const onToggleFullscreen = useCallback(() => {
    const el = registryRef.current.get(focusedTileIdRef.current)?.stageRef.current;
    if (!el) return;
    if (document.fullscreenElement) void exitPlayerFullscreen();
    else void el.requestFullscreen().catch(() => undefined);
  }, [exitPlayerFullscreen]);

  /* ------------------------------------------------- 窗口全屏（样式全屏）
   * 用西瓜播放器 cssFullscreen 的思路：只让播放器铺满**应用窗口**，
   * 不去动操作系统窗口 —— 这样 Win11 的任务栏依然可见、可点。
   * 真正的系统级全屏仍是右边那个「全屏」按钮（DOM Fullscreen API）。 */
  const onToggleWindowFullscreen = useCallback(() => {
    setCssFullscreen(!cssFullscreen);
  }, [cssFullscreen, setCssFullscreen]);

  /* 返回列表：若处于窗口全屏先退出，避免恢复应用外壳后仍占满屏幕 */
  const goBack = useCallback(async () => {
    await exitPlayerFullscreen();
    // 直接深链接 / 刷新后进入播放页时没有上一页可退，回到平台首页。
    if (location.key === "default") navigate(platformHomePath(backPlatform));
    else navigate(-1);
  }, [exitPlayerFullscreen, location.key, navigate, backPlatform]);

  /* ------------------------------------------------------------ 快捷键 */
  /**
   * 快捷键处理要读最新状态，但监听器不能跟着每次渲染重新注册。
   *
   * useXgPlayer 每次渲染都会返回新对象，如果把它放进依赖里，监听器会
   * "卸了再装"，排到弹层自己的 Esc 监听之后；弹层先关闭，外层就看不到
   * `[role="dialog"]`，于是同一次 Esc 又顺带退出全屏。
   * 值放进 ref，监听器只在挂载时注册一次，永远是这道 Escape 链上的第一个。
   */
  const keyStateRef = useRef({
    isFullscreen,
    shortcutsOpen,
    onToggleFullscreen,
    /** 分屏且多格：Esc 不该把用户踢出整个分屏页（阶段 5） */
    splitMulti: false,
  });
  keyStateRef.current = {
    isFullscreen,
    shortcutsOpen,
    onToggleFullscreen,
    splitMulti: embedded && tiles.length > 1,
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const {
        isFullscreen: fullscreenActive,
        shortcutsOpen: shortcuts,
        onToggleFullscreen: toggleFullscreen,
        splitMulti,
      } = keyStateRef.current;
      const focusedHandle = registryRef.current.get(focusedTileIdRef.current);
      const playerApi = focusedHandle?.getPlayer();

      if (isTypingTarget(event.target)) return;
      if (event.key === "?") {
        event.preventDefault();
        event.stopPropagation();
        setShortcutsOpen((open) => !open);
        return;
      }
      if (event.key === "Escape") {
        if (shortcuts) {
          setShortcutsOpen(false);
          event.stopPropagation();
          return;
        }
        // 弹层优先：让弹层自己关掉（它们的 Esc 监听也在捕获阶段）。
        // role="dialog" 是 portal 到 body 的，必须全局查；内联 role="menu"
        // 下拉只认聚焦格，避免别的格子开着的菜单挡住聚焦格的 Esc。
        if (hasOpenOverlay(focusedHandle?.stageRef.current)) return;
        // 全屏时 Esc 只负责退出全屏，绝不顺手把用户踢回列表。
        // document.fullscreenElement 覆盖 DOM 全屏，fullscreenActive 覆盖
        // 窗口全屏（cssFullscreen）和 Wails 原生全屏。
        if (document.fullscreenElement || fullscreenActive) {
          event.preventDefault();
          event.stopPropagation();
          void exitPlayerFullscreen();
          return;
        }
        // 原生事件可能晚到：再问一次窗口，是原生全屏就退出而不是返回。
        void isWindowFullscreen().then((fullscreen) => {
          if (fullscreen) {
            void exitPlayerFullscreen();
            return;
          }
          // Esc 刚刚已经退出过全屏（浏览器先消费了这一次按键）时，
          // 不要再把同一次按键解释成"返回上一页"。
          if (Date.now() - lastFullscreenExitRef.current < 500) return;
          // 分屏多格时 Esc 只负责关弹层 / 退全屏（上面已 return），
          // 不能顺手把整个分屏页踢回列表；要退出请用每格的关闭按钮。
          if (splitMulti) return;
          navigate(-1);
        });
        return;
      }
      if (shortcuts) return;
      switch (event.key.toLowerCase()) {
        case " ":
        case "k":
          event.preventDefault();
          event.stopPropagation();
          playerApi?.togglePlay();
          break;
        case "f":
          event.preventDefault();
          event.stopPropagation();
          toggleFullscreen();
          break;
        case "m":
          event.preventDefault();
          event.stopPropagation();
          playerApi?.toggleMute();
          break;
        default:
          break;
      }
    };
    // 必须用捕获阶段：xgplayer 的全局键盘插件会在 document 上对 Escape
    // 调用 stopPropagation()，挂在 window 冒泡阶段的监听器根本收不到这个键
    //（空格、M、? 不受影响）。捕获阶段先拿到，Esc 才能可靠退出全屏。
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [exitPlayerFullscreen, navigate]);

  /* 缺少房间号时的空态。
   * 原 PlayerPage 的 `if (!roomId) return ...` 位于所有 hook 之后，
   * 所以空态下全屏 / 快捷键 / 登录态监听依然挂着。这里保持同一语义：
   * 所有 hook 已执行完，只替换渲染结果，不卸载编排器。 */
  if (!tiles.length || !tiles[0].roomId) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyTitle}>未指定房间号</p>
        <p className={styles.emptyHint}>请从列表页进入直播间，或在顶栏搜索房间号</p>
        <button type="button" className={styles.primaryBtn} onClick={() => navigate("/")}>
          返回首页
        </button>
      </div>
    );
  }

  const contextValue: PlayerStageContextValue = {
    isFullscreen,
    cssFullscreen,
    nativeFullscreen,
    chromeHidden,
    focusedTileId,
    embedded,
    danmuPanelOpen,
    panelWidth,
    reloadEpoch,
    onlineEpoch,
    danmuPreferences,
    danmuBlock,
    setChromeHover,
    setDanmuPanelOpen,
    setPanelWidth,
    setStageTitle,
    goBack,
    onToggleFullscreen,
    onToggleWindowFullscreen,
    registerTile,
    unregisterTile,
  };

  return (
    <PlayerStageContext.Provider value={contextValue}>
      <div className={styles.page}>
        <h1 className="visually-hidden">{stageTitle}</h1>
        <div
          className={cn(
            styles.playerShell,
            embedded && styles.embedded,
            isFullscreen && styles.shellFull,
          )}
        >
          <div
            className={cn(styles.playerBody, bodyClassName)}
            data-tiles={embedded ? Math.min(tiles.length, 4) : undefined}
          >
            {tiles.map((tile) => (
              <PlayerTile
                key={tile.tileId}
                platform={tile.platform}
                roomId={tile.roomId}
                tileId={tile.tileId}
                focused={tile.tileId === focusedTileId}
                maximized={tile.tileId === maximizedTileId}
                onFocus={onFocusTile ? () => onFocusTile(tile.tileId) : undefined}
                onClose={onCloseTile ? () => onCloseTile(tile.tileId) : undefined}
              />
            ))}
          </div>
        </div>

        {shortcutsOpen && (
          <Modal title="快捷键" onClose={() => setShortcutsOpen(false)} width={420}>
            <dl className={styles.shortcutList}>
              {SHORTCUTS.map(([key, action]) => (
                <div key={key} className={styles.shortcutRow}>
                  <dt className={styles.shortcutKey}>{key}</dt>
                  <dd className={styles.shortcutAction}>{action}</dd>
                </div>
              ))}
            </dl>
          </Modal>
        )}
      </div>
    </PlayerStageContext.Provider>
  );
}

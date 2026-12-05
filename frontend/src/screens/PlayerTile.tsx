import { Ban, MonitorOff, RotateCw, Star, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  PLATFORM_LABEL,
  type DanmakuMessage,
  type LivePlatform,
  type Streamer,
  type StreamInfo,
} from "@/api";
import { SmoothImage } from "@/components/common/SmoothImage";
import { SignalMark } from "@/components/common/SignalMark";
import { BilibiliLoginButton } from "@/features/bilibili/BilibiliLoginButton";
import { DouyuLoginButton } from "@/features/douyu/DouyuLoginButton";
import { DanmuOverlay } from "@/features/player/DanmuOverlay";
import { DanmuPanel } from "@/features/player/DanmuPanel";
import { PlayerCaptionButtons } from "@/features/player/PlayerCaptionButtons";
import { PlayerControls } from "@/features/player/PlayerControls";
import { isDanmuBlocked } from "@/features/player/danmuSettings";
import { useXgPlayer, type PlayerSource } from "@/features/player/useXgPlayer";
import { cn } from "@/lib/cn";
import { loadRaw, saveRaw, splitVolumeKey, STORAGE_KEYS } from "@/lib/storage";
import { prepareStreamRelay, supportsStreamRelay } from "@/lib/streamRelay";
import { useFollow } from "@/state/FollowProvider";
import { useBlocklist } from "@/state/BlocklistProvider";
import { useToast } from "@/state/ToastProvider";
import styles from "./PlayerPage.module.css";
import { COLORFUL_DANMU_PLATFORMS, MAX_MESSAGES, MESSAGE_FLUSH_MS } from "./playerShared";
import { usePlayerStage } from "./playerStageContext";

interface PlayerTileProps {
  platform: LivePlatform;
  roomId: string;
  /** `${platform}:${roomId}` */
  tileId: string;
  /** 是否为当前聚焦格；阶段 2 起还会用于弹幕订阅门控 */
  focused: boolean;
  /** 分屏：点击格子时切焦点（单格模式不传，零变化） */
  onFocus?: () => void;
  /** 分屏：关闭此格（单格模式不传，X 仍是返回） */
  onClose?: () => void;
  /** 阶段 7：最大化显示（单格模式不传，零变化） */
  maximized?: boolean;
}

/**
 * 单个直播间的播放单元。
 *
 * 阶段 1 从 PlayerPage.tsx 原样抽出：所有 per-room 的 state / ref / effect
 * 与 `.stageCol` 那一段 DOM 都在这里，逻辑与取值一字未改。
 * 全局孤岛（usePlayerUi、全屏/键盘监听、chrome 自动隐藏、弹幕面板开关、
 * 快捷键弹窗）统一上提到 PlayerStage，通过 PlayerStageContext 注入。
 */
export function PlayerTile({
  platform,
  roomId,
  tileId,
  focused,
  onFocus,
  onClose,
  maximized,
}: PlayerTileProps) {
  const {
    isFullscreen,
    cssFullscreen,
    nativeFullscreen,
    chromeHidden,
    embedded,
    danmuPanelOpen,
    panelWidth,
    reloadEpoch,
    onlineEpoch,
    danmuPreferences,
    danmuBlock,
    setDanmuPanelOpen,
    setPanelWidth,
    setStageTitle,
    goBack,
    onToggleFullscreen,
    onToggleWindowFullscreen,
    registerTile,
    unregisterTile,
  } = usePlayerStage();

  /* 阶段 5：error-heal 等 effect 故意用陈旧闭包（只依赖 errorNonce），
   * 门控 toast 时不能读 props.focused 快照，统一用 ref 读最新焦点。 */
  const focusedRef = useRef(focused);
  focusedRef.current = focused;

  const stageRef = useRef<HTMLDivElement>(null);
  const playerHostRef = useRef<HTMLDivElement>(null);
  /** 轻量房间信息已确认未开播：此时忽略取流接口的失败，避免覆盖成错误态 */
  const roomOfflineRef = useRef(false);
  /** 断流自动重连：定时器 / 连续失败次数 */
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  /** 播放失败自动换线时，本房间已经试过的线路 */
  const attemptedLinesRef = useRef<Set<string>>(new Set());

  const { isFollowing, toggleFollow } = useFollow();
  const { isBlocked, toggleBlock } = useBlocklist();
  const { toast } = useToast();

  const {
    enabled: danmuEnabled,
    settings: danmuSettings,
    setEnabled: setDanmuEnabled,
    updateSettings: updateDanmuSettings,
  } = danmuPreferences;
  const {
    keywords: blockKeywords,
    keywordsLower: blockKeywordsLower,
    addKeyword: addBlockKeyword,
    removeKeyword: removeBlockKeyword,
    clearKeywords: clearBlockKeywords,
  } = danmuBlock;
  /** 订阅回调里用 ref 读最新关键词，避免因为关键词变化而重建弹幕连接 */
  const blockKeywordsLowerRef = useRef<string[]>(blockKeywordsLower);
  blockKeywordsLowerRef.current = blockKeywordsLower;

  const [info, setInfo] = useState<StreamInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(true);
  const [infoError, setInfoError] = useState<string | null>(null);
  /** 重新拉取房间信息 / 取流地址；自动重连也靠它触发 */
  const [reloadKey, setReloadKey] = useState(0);

  /* ---------------------------------------------------- 直播流断流自动重连 */
  /** 每次成功取流 +1：强制播放器重建（断流后即使 URL 没变也要换实例） */
  const [streamRevision, setStreamRevision] = useState(0);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [reconnecting, setReconnecting] = useState(false);
  /** 当前是否已确认"主播未开播"；重连期间不再误判 */
  const offline = Boolean(info && !info.isLive);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current != null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  /** 停掉自动重连并恢复普通状态（成功播放 / 确认下播 / 离开房间时调用） */
  const stopReconnect = useCallback(() => {
    clearReconnectTimer();
    reconnectAttemptRef.current = 0;
    setRetryAttempt(0);
    setReconnecting(false);
  }, [clearReconnectTimer]);

  /** 上游已确认未开播：落空态并停止重连 */
  const enterOffline = useCallback(
    (room?: Streamer) => {
      roomOfflineRef.current = true;
      stopReconnect();
      setInfo((prev) => {
        if (prev && !prev.isLive && !room) return prev;
        return {
          roomId: room?.id || prev?.roomId || roomId,
          platform,
          title: room?.title ?? prev?.title ?? "",
          nickname: room?.nickname ?? prev?.nickname ?? "",
          avatar: room?.avatar ?? prev?.avatar ?? "",
          isLive: false,
          variants: [],
          lines: [],
        };
      });
      setLoadingInfo(false);
    },
    [platform, roomId, stopReconnect],
  );

  /**
   * 安排一次重连。
   *
   * 指数退避 2s → 4s → 8s → 16s → 30s；重连动作只是重新拉房间信息 + 取流，
   * 新地址回来后 `streamRevision` 变化会强制重建播放器实例。
   */
  const scheduleReconnect = useCallback(
    (immediate = false) => {
      if (!roomId || roomOfflineRef.current) return;
      const attempt = reconnectAttemptRef.current + 1;
      reconnectAttemptRef.current = attempt;
      setRetryAttempt(attempt);
      setReconnecting(true);

      const delay = immediate
        ? 0
        : Math.min(30_000, 2_000 * 2 ** Math.min(attempt - 1, 4));
      clearReconnectTimer();
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        setReloadKey((key) => key + 1);
      }, delay);
    },
    [clearReconnectTimer, roomId],
  );

  /** 覆盖层里的「立即重连」：不等退避，马上重试 */
  const manualReconnect = useCallback(() => {
    reconnectAttemptRef.current = 0;
    setRetryAttempt(0);
    scheduleReconnect(true);
  }, [scheduleReconnect]);

  const [qualityId, setQualityId] = useState<string>(
    () => loadRaw(STORAGE_KEYS.playerQuality(platform), "source") || "source",
  );
  const [lineId, setLineId] = useState<string | null>(() => {
    const saved = loadRaw(STORAGE_KEYS.playerLine(platform), "");
    return saved || null;
  });

  /* 弹幕：订阅回调先写缓冲区，定时批量 flush 到 state（P-04） */
  const [messages, setMessages] = useState<DanmakuMessage[]>([]);
  const bufferRef = useRef<DanmakuMessage[]>([]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (bufferRef.current.length === 0) return;
      const batch = bufferRef.current;
      bufferRef.current = [];
      setMessages((prev) => {
        const next = [...prev, ...batch];
        return next.length > MAX_MESSAGES ? next.slice(-MAX_MESSAGES) : next;
      });
    }, MESSAGE_FLUSH_MS);
    return () => window.clearInterval(timer);
  }, []);

  /* ------------------------------------------------------------ 拉房间信息 */
  useEffect(() => {
    if (!roomId) {
      setLoadingInfo(false);
      setInfoError("缺少房间号");
      return;
    }
    let cancelled = false;
    roomOfflineRef.current = false;
    setLoadingInfo(true);
    setInfoError(null);

    // 先用一个轻量请求判断是否在播；未开播时可以立刻显示空态，不必等取流。
    api
      .getRoomInfo(platform, roomId)
      .then((room) => {
        if (cancelled || room.isLive) return;
        enterOffline(room);
      })
      .catch(() => {
        // 轻量检查失败不阻塞取流接口，由它给出最终结果或错误
      });

    api
      // 线路会决定后端用哪个 CDN 出流，所以线路变化时要重新解析一次取流地址。
      // 清晰度不需要：后端一次就把所有档位的 URL 都取回来了。
      .getStreamInfo(platform, roomId, lineId)
      .then((next) => {
        if (cancelled) return;

        // 断流后的"未开播"可能是上游瞬断：重连期间再问一次房间状态，
        // 只有两次都确认未开播才落到下播空态，避免网络抖动就误报"主播下线"。
        if (!next.isLive && !roomOfflineRef.current && reconnectAttemptRef.current > 0) {
          void api
            .getRoomInfo(platform, roomId)
            .then((room) => {
              if (cancelled) return;
              if (room.isLive) {
                scheduleReconnect();
                return;
              }
              enterOffline(room);
            })
            .catch(() => {
              if (!cancelled) scheduleReconnect();
            });
          return;
        }

        if (!next.isLive) {
          roomOfflineRef.current = true;
          stopReconnect();
        }
        setInfo(next);
        // 即使 URL 字符串完全没变，也换掉播放器实例：旧实例的 FLV 读取器
        // 已经结束，单靠 xgplayer.retry() 拉不回来。
        setStreamRevision((revision) => revision + 1);
      })
      .catch((err: unknown) => {
        if (cancelled || roomOfflineRef.current) return;
        setInfoError(err instanceof Error ? err.message : "房间信息加载失败");
        // 网络恢复前一直按退避重试；确认下播会由轻量检查 / 复核分支停掉。
        scheduleReconnect();
      })
      .finally(() => {
        if (!cancelled) setLoadingInfo(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    platform,
    roomId,
    reloadKey,
    reloadEpoch,
    lineId,
    enterOffline,
    scheduleReconnect,
    stopReconnect,
  ]);

  /* ------------------------------------------------- 不再向 Navbar 推送主播信息 */
  // 产品要求：主播信息只出现在播放器自己的顶栏，应用导航栏保持干净。

  /* -------------------------------------------------------------- 弹幕订阅 */
  // P-05：依赖平台 + 房间号，而不是整个 info 对象。
  // 切线路时 info 会变成新对象，但房间没变，弹幕连接不应该重建。
  const infoPlatform = info?.platform;
  const infoRoomId = info?.roomId;
  // 阶段 2：仅聚焦格持有弹幕订阅（后端同一时刻只监听一个房间）。
  // 单格模式 focused 恒为 true，行为与改前一致；分屏切焦点时旧订阅先退订、
  // 新订阅再启动，后端的 Start(stopCurrent) + Stop(roomID) 天然适配这个顺序。
  useEffect(() => {
    if (!focused || !infoPlatform || !infoRoomId || !danmuEnabled) return;
    bufferRef.current = [];
    setMessages([]);
    const unsubscribe = api.subscribeDanmaku(infoPlatform, infoRoomId, (msg) => {
      // 屏蔽词在这里就拦掉：视频弹幕层和右侧弹幕列表都不该出现
      if (isDanmuBlocked(msg.content, blockKeywordsLowerRef.current)) return;
      // 正文保持原样（`[捂脸]` 这类文字表情由渲染层还原成图片，见 lib/emoticons.ts）
      const buffer = bufferRef.current;
      buffer.push(msg);
      // 极端高并发时先截断，避免缓冲区无限增长
      if (buffer.length > MAX_MESSAGES * 2) buffer.splice(0, buffer.length - MAX_MESSAGES);
    });
    return unsubscribe;
  }, [focused, infoPlatform, infoRoomId, danmuEnabled]);

  /* ----------------------------------------------------------------- 播放 */
  const variant = useMemo(() => {
    if (!info) return null;
    return info.variants.find((v) => v.id === qualityId) ?? info.variants[0] ?? null;
  }, [info, qualityId]);

  /**
   * 当前实际画质：斗鱼会对匿名请求降级，请求"原画2K60"可能只下发"蓝光4M"。
   * 菜单保留平台原始档位名，当前选择按钮显示服务端确认的实际档位。
   */
  const appliedVariant = useMemo(() => {
    if (!info || !variant || variant.appliedRate == null) return null;
    return info.variants.find((item) => item.id === String(variant.appliedRate)) ?? null;
  }, [info, variant]);
  const currentQualityLabel = variant
    ? appliedVariant?.label ?? (variant.unconfirmed ? `未确认 · ${variant.label}` : null)
    : null;

  // U-06：未开播不拉流，避免无谓的重连与"流加载失败"
  /* ------------------------------------------------ 斗鱼续流（本地中继）
   * 斗鱼 flv 直链 300 秒后被 CDN 主动断开，交给 Go 侧中继在 FLV tag 边界接续。
   * 其它平台没有这个硬期限，继续直连（少一层中转、延迟更低）。 */
  const activeLineId = useMemo(() => {
    if (lineId && info?.lines.some((line) => line.id === lineId)) return lineId;
    return info?.lines[0]?.id ?? "";
  }, [info, lineId]);

  const relayTarget = useMemo(() => {
    if (!info || !info.isLive || !supportsStreamRelay(info.platform)) return null;
    return { roomId: info.roomId, quality: variant?.id ?? "", line: activeLineId };
  }, [activeLineId, info, variant]);
  const relayKey = relayTarget
    ? `${relayTarget.roomId}|${relayTarget.quality}|${relayTarget.line}`
    : "";
  const [relay, setRelay] = useState<{ key: string; url: string | null } | null>(null);
  /** 中继在本房间不可用时（极少见）标记一下，之后一律直连，避免反复试错 */
  const relayDisabledRef = useRef<string>("");

  useEffect(() => {
    if (!relayTarget || !relayKey) return;
    if (relayDisabledRef.current === relayTarget.roomId) {
      setRelay({ key: relayKey, url: null });
      return;
    }
    let cancelled = false;
    void prepareStreamRelay(relayTarget.roomId, relayTarget.quality, relayTarget.line).then(
      (url) => {
        if (!cancelled) setRelay({ key: relayKey, url });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [relayKey, relayTarget]);

  // 换房间时重新允许中继
  useEffect(() => {
    relayDisabledRef.current = "";
  }, [platform, roomId]);

  // 中继地址还没就绪时先不建播放器，避免"先直连再重建"导致闪一下
  const relayReady = !relayKey || relay?.key === relayKey;
  const relayURL = relay?.key === relayKey ? relay?.url ?? null : null;
  const playerSource: PlayerSource | null =
    info?.isLive && relayReady
      ? relayURL
        ? { url: relayURL, format: "flv", nonce: streamRevision }
        : variant
          ? { url: variant.url, format: variant.format, nonce: streamRevision }
          : null
      : null;
  // 分屏模式下每个格子用独立音量键（各分屏独立有声）；单格模式不传 options，
  // useXgPlayer 走默认的全局 dtv_player_volume_v1，行为零变化。
  const player = useXgPlayer(
    playerHostRef,
    playerSource,
    true,
    embedded ? { volumeKey: splitVolumeKey(tileId) } : undefined,
  );

  /** 把最新的 player API 暴露给编排器（它每次渲染都是新对象，存 ref 再读）。 */
  const playerRefForStage = useRef(player);
  playerRefForStage.current = player;
  const getPlayer = useCallback(() => playerRefForStage.current, []);

  useEffect(() => {
    registerTile(tileId, { stageRef, getPlayer });
    return () => unregisterTile(tileId);
  }, [tileId, stageRef, getPlayer, registerTile, unregisterTile]);

  /* 未开播：每 30 秒自动刷新一次房间信息 */
  useEffect(() => {
    if (!info || info.isLive) return;
    const timer = window.setInterval(() => setReloadKey((k) => k + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [info]);

  /* ---------------------------------------------------- 播放失败自动换线 */
  const onQuality = useCallback(
    (id: string) => {
      setQualityId(id);
      saveRaw(STORAGE_KEYS.playerQuality(platform), id);
    },
    [platform],
  );

  const onLine = useCallback(
    (id: string) => {
      setLineId(id);
      saveRaw(STORAGE_KEYS.playerLine(platform), id);
      attemptedLinesRef.current = new Set();
    },
    [platform],
  );

  const reloadStream = useCallback(() => {
    stopReconnect();
    attemptedLinesRef.current = new Set();
    setReloadKey((k) => k + 1);
  }, [stopReconnect, setReloadKey]);

  /* ---------------------------------------------------- 直播流自愈（第二层）
   * 第一层是 xgplayer-flv / hls.js 自己的 chunk 重试；这里负责"地址失效"：
   * 重新拉房间信息 → 重新取流 → 用新的 streamRevision 重建播放器。 */

  /** 换房间 / 离开页面时清掉重连定时器与换线记录 */
  useEffect(() => {
    stopReconnect();
    attemptedLinesRef.current = new Set();
  }, [platform, roomId, stopReconnect]);

  useEffect(() => () => clearReconnectTimer(), [clearReconnectTimer]);

  /** 播放恢复：清掉退避；如果刚才在自动重连，给一次轻提示 */
  useEffect(() => {
    if (player.state !== "playing") return;
    const wasReconnecting = reconnectAttemptRef.current > 0;
    stopReconnect();
    attemptedLinesRef.current = new Set();
    // 阶段 5：自动重连提示只给聚焦格，避免 4 个格子同时弹 4 条 toast。
    if (wasReconnecting && focusedRef.current) toast("直播已重新连接", "success");
  }, [player.state, stopReconnect, toast]);

  /**
   * 加载 / 缓冲卡住太久时视作断流。
   *
   * 有些 CDN 断流不会触发 error，只是永远停在 loading / buffering；
   * 首次加载保留 20 秒，给握手、取流、首个关键帧和 8 秒预缓冲留余量；
   * 已经播放过再卡住则 10 秒就重建，避免用户盯着冻结画面等太久。
   */
  useEffect(() => {
    if (offline || reconnecting || !info?.isLive) return;
    if (player.state !== "buffering" && player.state !== "loading") return;
    const delay = player.state === "buffering" ? 10_000 : 20_000;
    const timer = window.setTimeout(() => scheduleReconnect(), delay);
    return () => window.clearTimeout(timer);
  }, [player.state, offline, reconnecting, info?.isLive, scheduleReconnect]);

  /** 网络恢复（系统从离线变在线）时不用等退避，立刻重试。
   * 监听本身在 PlayerStage 里只有一份，这里只消费 onlineEpoch。 */
  useEffect(() => {
    if (onlineEpoch === 0) return;
    if (reconnectTimerRef.current != null || reconnectAttemptRef.current > 0) {
      scheduleReconnect(true);
    }
  }, [onlineEpoch, scheduleReconnect]);

  /**
   * 播放错误的统一处理：中继回退 → 换线路 → 自动重连。
   *
   * 只依赖 errorNonce，保证每一次真实的 error 事件只处理一次；
   * info / 线路 / 中继地址的变化不会让这段逻辑重跑。
   */
  useEffect(() => {
    if (!player.errorNonce || roomOfflineRef.current) return;

    // 中继播放失败（端口被占、WebView 拒绝 http 本地地址等）时先回退直连。
    if (relayURL && info) {
      relayDisabledRef.current = info.roomId;
      setRelay({ key: relayKey, url: null });
      console.warn("[stream-relay] 中继播放失败，本房间回退直连");
      return;
    }

    // 还有没试过的线路：先换线。
    if (info && info.lines.length > 1) {
      const attempted = attemptedLinesRef.current;
      if (activeLineId) attempted.add(activeLineId);
      const next = info.lines.find((line) => !attempted.has(line.id));
      if (next) {
        // 阶段 5：自动换线提示同样只给聚焦格。
        if (focusedRef.current) toast(`线路不可用，已切换到「${next.label}」`, "info");
        setLineId(next.id);
        saveRaw(STORAGE_KEYS.playerLine(platform), next.id);
        return;
      }
    }

    // 所有线路都失败：进入自动重连（重新取流 + 重建播放器）。
    scheduleReconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [player.errorNonce]);

  /* 外壳的无障碍标题原来直接读 PlayerPage 的 info，现在由 tile 上报。
   * 阶段 5：分屏时只有聚焦格上报，避免 N 个格子互相覆盖标题；
   * focused 进依赖，切焦点时新聚焦格会重新上报一次。 */
  useEffect(() => {
    if (!focused) return;
    setStageTitle(info ? `${info.nickname} 的直播间` : "直播间");
  }, [focused, info, setStageTitle]);

  const followed = info ? isFollowing(info.platform, info.roomId) : false;
  const blocked = info ? isBlocked(info.platform, info.roomId) : false;
  const colorfulSupported = Boolean(
    info && COLORFUL_DANMU_PLATFORMS.includes(info.platform),
  );

  const handleToggleBlock = useCallback(() => {
    if (!info) return;
    const nowBlocked = toggleBlock({
      platform: info.platform,
      id: info.roomId,
      nickname: info.nickname,
      avatar: info.avatar,
    });
    toast(
      nowBlocked ? "已屏蔽，可在左侧「屏蔽名单」恢复" : "已取消屏蔽",
      nowBlocked ? "info" : "success",
    );
  }, [info, toggleBlock, toast]);

  /* ------------------------------------------------------------------ 渲染 */
  return (
    <>
      <div
        className={cn(
          styles.stageCol,
          embedded && focused && styles.stageColFocused,
        )}
        data-maximized={embedded && maximized ? "true" : undefined}
        onPointerDown={onFocus}
      >
        <div
          className={cn(styles.stage, chromeHidden && styles.stageIdle)}
          ref={stageRef}
        >
          <div className={styles.videoHost} ref={playerHostRef} />

          {/* 样式全屏时应用标题栏被隐藏：铺一层拖拽区，按住画面就能移动窗口。
              它压在视频之上、chrome 之下，所以控制栏/按钮仍然可点。 */}
          {cssFullscreen && <div className={styles.dragRegion} aria-hidden="true" />}

          <DanmuOverlay
            messages={messages}
            enabled={focused && danmuEnabled && !offline}
            settings={danmuSettings}
            colorfulSupported={colorfulSupported}
            platform={info?.platform ?? platform}
          />

          {/* ------------------------------------------- 悬浮 chrome 层
              主播信息 + 控制条都盖在画面上（对齐老项目），不占布局高度；
              全屏下鼠标静止后淡出，移动鼠标立刻回来。
              data-player-chrome 供 PlayerStage 的 idle 复查做命中测试。 */}
          <div
            className={cn(styles.chrome, chromeHidden && styles.chromeHidden)}
            data-player-chrome=""
          >
            <div
              className={cn(
                styles.topbar,
                (nativeFullscreen || cssFullscreen) && styles.topbarWithCaption,
              )}
            >
              <button
                type="button"
                className={styles.backBtn}
                onClick={() => (onClose ? onClose() : void goBack())}
                aria-label={onClose ? "关闭此分屏" : "返回"}
                title={onClose ? "关闭此分屏" : "返回（Esc）"}
              >
                <X size={19} strokeWidth={2.4} />
              </button>

              {info && (
                <div className={styles.streamerPill}>
                  <span className={styles.pillAvatar}>
                    <SmoothImage src={info.avatar} alt={info.nickname} rounded />
                  </span>
                  <span className={styles.pillMeta}>
                    <span className={styles.pillTitle}>{info.title}</span>
                    <span className={styles.pillSub}>
                      {PLATFORM_LABEL[info.platform]} · {info.nickname} · ID:{info.roomId}
                    </span>
                  </span>
                  <span
                    className={cn(
                      styles.status,
                      info.isLive ? styles.statusLive : styles.statusOff,
                    )}
                  >
                    {info.isLive ? "直播中" : "未开播"}
                  </span>
                  <button
                    type="button"
                    className={cn(styles.followBtn, followed && styles.followBtnOn)}
                    onClick={() =>
                      toggleFollow({
                        id: info.roomId,
                        platform: info.platform,
                        nickname: info.nickname,
                        title: info.title,
                        avatar: info.avatar,
                        cover: "",
                        viewers: 0,
                        categoryName: "",
                        isLive: info.isLive,
                      })
                    }
                  >
                    <Star
                      size={14}
                      strokeWidth={2.4}
                      fill={followed ? "currentColor" : "none"}
                    />
                    {followed ? "已关注" : "关注"}
                  </button>
                  <button
                    type="button"
                    className={cn(styles.followBtn, blocked && styles.blockBtnOn)}
                    onClick={handleToggleBlock}
                    aria-pressed={blocked}
                    title={blocked ? "取消屏蔽" : "屏蔽（加入屏蔽名单）"}
                  >
                    <Ban size={14} strokeWidth={2.4} />
                    {blocked ? "已屏蔽" : "屏蔽"}
                  </button>
                  {info.platform === "bilibili" && (
                    <BilibiliLoginButton variant="compact" />
                  )}
                  {info.platform === "douyu" && (
                    <DouyuLoginButton variant="compact" />
                  )}
                </div>
              )}
            </div>

            {/* 系统全屏 / 窗口全屏下应用标题栏都被播放器盖住：把三个窗口按钮
                搬到画面右上角，跟控制栏/主播信息一起淡出。两者视觉与行为完全一致。 */}
            {(nativeFullscreen || cssFullscreen) && (
              <PlayerCaptionButtons className={styles.captionDock} active={focused} />
            )}

            {info && (
              // 底栏自带 position/z-index 层叠上下文，WebKitGTK 下只靠父层
              // .chrome 继承 visibility:hidden 不可靠；与顶栏胶囊同样直接挂上
              // chromeHidden，确保鼠标静止后一起淡出（与非分屏一致）。
              <div className={cn(styles.controlsDock, chromeHidden && styles.chromeHidden)}>
                <PlayerControls
                  active={focused}
                  playState={player.state}
                  busy={loadingInfo || player.state === "loading"}
                  onTogglePlay={player.togglePlay}
                  onReload={reloadStream}
                  volume={player.volume}
                  onVolume={player.setVolume}
                  onToggleMute={player.toggleMute}
                  qualities={info.variants}
                  qualityId={variant?.id ?? ""}
                  qualityLabel={currentQualityLabel ?? undefined}
                  onQuality={onQuality}
                  lines={info.lines}
                  lineId={activeLineId}
                  onLine={onLine}
                  danmuEnabled={danmuEnabled}
                  onToggleDanmu={() => setDanmuEnabled(!danmuEnabled)}
                  danmuSettings={danmuSettings}
                  onDanmuSettingsChange={updateDanmuSettings}
                  colorfulSupported={colorfulSupported}
                  blockKeywords={blockKeywords}
                  onAddBlockKeyword={addBlockKeyword}
                  onRemoveBlockKeyword={removeBlockKeyword}
                  onClearBlockKeywords={clearBlockKeywords}
                  danmuPanelOpen={danmuPanelOpen}
                  onToggleDanmuPanel={() => setDanmuPanelOpen((open) => !open)}
                  pipSupported={player.pipSupported}
                  pipActive={player.pipActive}
                  onTogglePip={player.togglePip}
                  isFullscreen={nativeFullscreen}
                  cssFullscreen={cssFullscreen}
                  onToggleFullscreen={onToggleFullscreen}
                  onToggleWindowFullscreen={onToggleWindowFullscreen}
                  hidden={chromeHidden}
                />
              </div>
            )}
          </div>

          {/* 状态覆盖层 */}
          {!offline && !reconnecting && (loadingInfo || player.state === "loading") && (
            <div className={styles.overlay}>
              <SignalMark size={30} animated />
              <p className={styles.overlayText}>正在拉取直播流…</p>
            </div>
          )}

          {!offline && reconnecting && (
            <div className={styles.overlay}>
              <SignalMark size={30} animated />
              <p className={styles.overlayTitle}>直播流连接中断</p>
              <p className={styles.overlayText}>
                正在进行第 {retryAttempt} 次自动重连，网络恢复后会继续播放
              </p>
              <button type="button" className={styles.primaryBtn} onClick={manualReconnect}>
                <RotateCw size={13} strokeWidth={2.4} />
                立即重连
              </button>
            </div>
          )}

          {!offline && !reconnecting && player.state === "buffering" && (
            <div className={styles.buffering}>
              <SignalMark size={14} animated />
              缓冲中…
            </div>
          )}

          {offline && (
            <div className={styles.overlay}>
              <span className={styles.offlineIcon} aria-hidden="true">
                <MonitorOff size={26} strokeWidth={1.8} />
              </span>
              <p className={styles.overlayTitle}>主播暂时没有开播</p>
              <p className={styles.overlayText}>开播后会自动加载，也可以手动刷新试试</p>
              <button type="button" className={styles.primaryBtn} onClick={reloadStream}>
                <RotateCw size={13} strokeWidth={2.4} />
                立即刷新
              </button>
            </div>
          )}

          {!offline && !reconnecting && (infoError || player.error) && (
            <div className={styles.overlay}>
              <p className={styles.overlayText}>{infoError ?? player.error}</p>
              {info && info.lines.length > 1 && (
                <p className={styles.overlayHint}>已尝试自动切换线路，仍失败可手动换线</p>
              )}
              <button type="button" className={styles.primaryBtn} onClick={reloadStream}>
                重试
              </button>
            </div>
          )}
        </div>
      </div>

      {!embedded && focused && !isFullscreen && danmuPanelOpen && (
        <div className={styles.panelSlot}>
          <DanmuPanel
            messages={messages}
            onClose={() => setDanmuPanelOpen(false)}
            width={panelWidth}
            onWidthChange={setPanelWidth}
            platform={info?.platform ?? platform}
          />
        </div>
      )}
    </>
  );
}

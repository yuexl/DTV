import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { LIVE_PLATFORMS, type LivePlatform } from "@/api";
import { splitPath } from "@/lib/navigation";

/**
 * 分屏会话状态（阶段 3）。
 *
 * `tiles` 的唯一真源是 URL：`#/split?rooms=douyu:123,huya:456`。
 * 这样 F5 / 深链接 / 浏览器前进后退都能还原格子名单，符合 HashRouter 约定。
 * `focusedTileId` 是内存态，不进 URL（刷新后回到第一格即可）。
 */

export interface SplitTile {
  platform: LivePlatform;
  roomId: string;
  tileId: string;
}

export const MAX_SPLIT_TILES = 4;

/**
 * 解析 `rooms` 参数。格式 `platform:roomId[,platform:roomId...]`。
 * 严格校验平台、丢弃空房间号、按 tileId 去重、最多保留 4 个。
 */
export function parseRooms(raw: string | null): SplitTile[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const tiles: SplitTile[] = [];
  for (const part of raw.split(",")) {
    const sep = part.indexOf(":");
    if (sep <= 0) continue;
    const platform = part.slice(0, sep).trim();
    const roomId = part.slice(sep + 1).trim();
    if (!(LIVE_PLATFORMS as readonly string[]).includes(platform) || !roomId) continue;
    const tileId = `${platform}:${roomId}`;
    if (seen.has(tileId)) continue;
    seen.add(tileId);
    tiles.push({ platform: platform as LivePlatform, roomId, tileId });
    if (tiles.length >= MAX_SPLIT_TILES) break;
  }
  return tiles;
}

/** addTile 的结果，供 UI 层给出可观察反馈（阶段 6）。 */
export type AddTileResult = "added" | "duplicate" | "full";

export interface SplitScreenContextValue {
  tiles: SplitTile[];
  focusedTileId: string;
  /** 阶段 7：最大化显示的格子；null 表示正常网格。始终指向当前 tiles 中的某一格。 */
  maximizedTileId: string | null;
  /** 焦点格；点击格子或新加入时更新。始终指向当前 tiles 中的某一格。 */
  focus: (tileId: string) => void;
  /** 阶段 7：切换某格的最大化状态（再次调用同一格则还原）。会自动把焦点带过去。 */
  toggleMaximize: (tileId: string) => void;
  /** 加入一个直播间：added 已加入、duplicate 已在名单中（只聚焦）、full 已达上限。 */
  addTile: (platform: LivePlatform, roomId: string) => AddTileResult;
  /** 移除一格；移除后自动重新指派焦点。 */
  removeTile: (tileId: string) => void;
  /** 阶段 6：退出分屏 —— 清掉草稿并回到列表（有历史则回退，深链接直达则回首页）。 */
  exitSplit: () => void;
}

const SplitScreenContext = createContext<SplitScreenContextValue | null>(null);

export function useSplitScreen(): SplitScreenContextValue {
  const ctx = useContext(SplitScreenContext);
  if (!ctx) throw new Error("useSplitScreen 必须在 SplitScreenProvider 内使用");
  return ctx;
}

export function SplitScreenProvider({ children }: { children: ReactNode }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { pathname, key: locationKey } = useLocation();

  // URL 是唯一真源：每次 search 变化重新解析，F5 / 深链接天然可用。
  // 依赖用字符串而非 params 对象，避免 URLSearchParams 身份变化导致反复重算。
  const roomsRaw = params.get("rooms");
  const tiles = useMemo(() => parseRooms(roomsRaw), [roomsRaw]);

  // 焦点是内存态。用 effect 修正「焦点指向已不存在的格子」，
  // 而不是每次渲染派生，避免 addTile/removeTile 后焦点闪烁。
  const [focusedTileId, setFocusedTileId] = useState<string>(() => tiles[0]?.tileId ?? "");
  /** 阶段 7：最大化状态是内存态（不进 URL、不进 sessionStorage），刷新即还原网格。 */
  const [maximizedTileId, setMaximizedTileId] = useState<string | null>(null);
  const tilesRef = useRef(tiles);
  tilesRef.current = tiles;

  // 从列表页再次点「加入分屏」时，当前 URL 上没有 rooms（返回列表后历史条目
  // 就是列表页）。若只看当前 URL，第二次点击会把第一格覆盖掉 —— UI 入口
  // 将永远只能有 1 格。保留最近一次非空名单作草稿供追加。
  // URL 仍是 /split 渲染的唯一真源：F5 / 深链接用 URL 恢复，清空名单时同步清草稿。
  const lastRoomsRef = useRef<SplitTile[]>(tiles);
  useEffect(() => {
    if (tiles.length) lastRoomsRef.current = tiles;
  }, [tiles]);

  useEffect(() => {
    const current = tilesRef.current;
    if (!current.length) {
      setFocusedTileId("");
      setMaximizedTileId(null);
      return;
    }
    setFocusedTileId((prev) =>
      current.some((tile) => tile.tileId === prev) ? prev : current[0].tileId,
    );
    // 阶段 7：最大化的格子被关掉 / URL 里被删掉时，自动还原网格。
    setMaximizedTileId((prev) =>
      prev && current.some((tile) => tile.tileId === prev) ? prev : null,
    );
  }, [tiles]);

  const focus = useCallback((tileId: string) => {
    setFocusedTileId(tileId);
  }, []);

  const toggleMaximize = useCallback((tileId: string) => {
    setMaximizedTileId((prev) => (prev === tileId ? null : tileId));
    setFocusedTileId(tileId);
  }, []);

  const commit = useCallback(
    (next: SplitTile[], replace: boolean) => {
      navigate(splitPath(next.map((tile) => tile.tileId)), { replace });
    },
    [navigate],
  );

  const addTile = useCallback(
    (platform: LivePlatform, roomId: string): AddTileResult => {
      const tileId = `${platform}:${roomId}`;
      // 已在 /split（URL 带 rooms）以 URL 为准；在列表页则用草稿追加。
      const current = tilesRef.current.length ? tilesRef.current : lastRoomsRef.current;
      if (current.some((tile) => tile.tileId === tileId)) {
        setFocusedTileId(tileId);
        // 从列表页重复点同一张卡片：不新增，但跳回分屏页让用户看到已有格子。
        if (!pathname.startsWith("/split")) {
          navigate(splitPath(current.map((tile) => tile.tileId)), { replace: false });
        }
        return "duplicate";
      }
      if (current.length >= MAX_SPLIT_TILES) return "full";
      const next = [...current, { platform, roomId, tileId }];
      setFocusedTileId(tileId);
      // 已在 /split 时 replace，避免每次加格子都堆一条历史；
      // 从首页/列表页进入用 push，返回键能回到列表。
      commit(next, pathname.startsWith("/split"));
      return "added";
    },
    [commit, navigate, pathname],
  );

  const removeTile = useCallback(
    (tileId: string) => {
      const next = tilesRef.current.filter((tile) => tile.tileId !== tileId);
      if (next.length === 0) {
        // 全部关闭：清草稿，避免下次从列表页添加时复活已关闭的房间。
        lastRoomsRef.current = [];
        navigate("/", { replace: pathname.startsWith("/split") });
        return;
      }
      setFocusedTileId((prev) =>
        prev === tileId ? (next[0]?.tileId ?? "") : prev,
      );
      commit(next, pathname.startsWith("/split"));
    },
    [commit, navigate, pathname],
  );

  const exitSplit = useCallback(() => {
    // 清草稿：退出即结束本次分屏会话，下次从列表点卡片重新开始。
    lastRoomsRef.current = [];
    // 从列表页 push 进来时用回退，返回键语义仍由那一条历史记录承担；
    // 深链接直达（location.key === "default"）没有上一页，直接回首页。
    if (locationKey === "default") navigate("/");
    else navigate(-1);
  }, [locationKey, navigate]);

  const value = useMemo<SplitScreenContextValue>(
    () => ({
      tiles,
      focusedTileId,
      maximizedTileId,
      focus,
      toggleMaximize,
      addTile,
      removeTile,
      exitSplit,
    }),
    [
      tiles,
      focusedTileId,
      maximizedTileId,
      focus,
      toggleMaximize,
      addTile,
      removeTile,
      exitSplit,
    ],
  );

  return <SplitScreenContext.Provider value={value}>{children}</SplitScreenContext.Provider>;
}

import { createContext, useContext, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { LivePlatform } from "@/api";
import type { DanmuUserSettings } from "@/features/player/danmuSettings";
import type { UseXgPlayerResult } from "@/features/player/useXgPlayer";

/** 一个分屏格子的描述；URL 由 PlayerPage / SplitViewPage 解析好后传进来。 */
export interface TileDescriptor {
  platform: LivePlatform;
  roomId: string;
  /** `${platform}:${roomId}`，与 routes.tsx 的 PlayerRoute key 规则一致 */
  tileId: string;
}

/**
 * 每个 tile 注册给编排器的句柄。
 *
 * 只保留编排器真正需要的东西，且都是稳定引用：stageRef 用于全屏切换，
 * getPlayer 读取最新的 useXgPlayer 返回值（它每次渲染都是新对象，不能存快照）。
 */
export interface TileHandle {
  stageRef: RefObject<HTMLDivElement | null>;
  getPlayer: () => UseXgPlayerResult;
}

/** useDanmuPreferences() 的返回值形状（子集即可，结构类型兼容）。 */
export interface DanmuPreferencesValue {
  enabled: boolean;
  settings: DanmuUserSettings;
  setEnabled: (enabled: boolean) => void;
  updateSettings: (patch: Partial<DanmuUserSettings>) => void;
}

/** useDanmuBlock() 的返回值形状（子集即可）。 */
export interface DanmuBlockValue {
  keywords: string[];
  keywordsLower: string[];
  addKeyword: (raw: string) => boolean;
  removeKeyword: (keyword: string) => void;
  clearKeywords: () => void;
}

export interface PlayerStageContextValue {
  /* 全局可见状态（来自 PlayerUiProvider / PlayerStage 自身） */
  isFullscreen: boolean;
  cssFullscreen: boolean;
  nativeFullscreen: boolean;
  chromeHidden: boolean;
  focusedTileId: string;
  /**
   * 是否为「分屏嵌入」模式（阶段 2 起）。
   * 单格 /player 恒为 false：外壳全屏 / 拖拽区 / 窗口按钮等仍是整窗口语义，
   * 音量也继续走全局键。分屏视图传 true 后，格子改用独立音量键与嵌入样式。
   */
  embedded: boolean;
  danmuPanelOpen: boolean;
  panelWidth: number;
  /** 登录态变化：所有 tile 都要重新取流（原来是 PlayerPage 里的 window 监听） */
  reloadEpoch: number;
  /** 网络恢复：所有 tile 都尝试立即重连（原来是 PlayerPage 里的 window 监听） */
  onlineEpoch: number;
  /** 弹幕偏好与屏蔽词是 localStorage 全局设置，只保留一份实例 */
  danmuPreferences: DanmuPreferencesValue;
  danmuBlock: DanmuBlockValue;

  /* 全局动作 */
  setChromeHover: Dispatch<SetStateAction<boolean>>;
  setDanmuPanelOpen: Dispatch<SetStateAction<boolean>>;
  setPanelWidth: Dispatch<SetStateAction<number>>;
  /** 更新外壳里的无障碍标题（原来直接读 PlayerPage 的 info） */
  setStageTitle: (title: string) => void;
  goBack: () => void;
  onToggleFullscreen: () => void;
  onToggleWindowFullscreen: () => void;

  /* tile 注册表：单一编排器据此把键盘 / 全屏动作分发给聚焦格 */
  registerTile: (tileId: string, handle: TileHandle) => void;
  unregisterTile: (tileId: string) => void;
}

export const PlayerStageContext = createContext<PlayerStageContextValue | null>(null);

export function usePlayerStage(): PlayerStageContextValue {
  const ctx = useContext(PlayerStageContext);
  if (!ctx) throw new Error("usePlayerStage 必须在 PlayerStage 内使用");
  return ctx;
}

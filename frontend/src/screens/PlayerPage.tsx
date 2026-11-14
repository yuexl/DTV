import { useSearchParams } from "react-router-dom";
import { PlayerStage } from "./PlayerStage";
import { parsePlatform } from "./playerShared";

/**
 * 单房间播放页（`/player?platform=&roomId=`）的瘦壳。
 *
 * 阶段 1 把 1078 行实现拆成了 `PlayerStage`（全局编排器，单一全局监听）
 * + `PlayerTile`（每房间的 state / effect / 画面层）；这里只负责读 URL 参数，
 * 把 1 个格子交给 PlayerStage。空房间号的空态由 PlayerStage 在所有 hook
 * 挂载之后渲染，行为与拆分前一致。
 * 分屏视图后续会以 N 个格子复用同一套组件。
 */
export function PlayerPage() {
  const [params] = useSearchParams();
  const platform = parsePlatform(params.get("platform"));
  const roomId = params.get("roomId") ?? "";
  const tileId = `${platform}:${roomId}`;

  return (
    <PlayerStage
      tiles={[{ platform, roomId, tileId }]}
      focusedTileId={tileId}
      backPlatform={platform}
    />
  );
}

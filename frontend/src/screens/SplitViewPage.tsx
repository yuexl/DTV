import { useNavigate } from "react-router-dom";
import { useSplitScreen } from "@/state/SplitScreenProvider";
import { PlayerStage } from "./PlayerStage";
import styles from "./SplitViewPage.module.css";

/**
 * 分屏页（阶段 3）。
 *
 * 房间名单的唯一真源是 URL（`#/split?rooms=douyu:123,huya:456`），由
 * SplitScreenProvider 解析。这里只负责把 tiles 交给已有的 PlayerStage ——
 * 阶段 1 抽出的编排器天然支持 N 个格子：它持有唯一一套全局监听，并用
 * key={tileId} 保证增删格子时其它格子不重挂载。
 *
 * 特意不给本页加 `key={rooms}`：那会在每次增删格子时整页重建、
 * 把所有播放器一起重载。
 *
 * 格数 / 最大化 / 退出分屏已移到顶栏 PlatformTabs 之后（见 Navbar.tsx
 * 的 splitTools），本页不再单独占一行工具条，视频区多出一行高度。
 */
export function SplitViewPage() {
  const { tiles, focusedTileId, maximizedTileId, focus, removeTile } = useSplitScreen();
  const navigate = useNavigate();

  if (!tiles.length) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyTitle}>还没有分屏直播间</p>
        <p className={styles.emptyHint}>
          在首页卡片上点「加入分屏」添加，最多 4 个
        </p>
        <button type="button" className={styles.primaryBtn} onClick={() => navigate("/")}>
          返回首页
        </button>
      </div>
    );
  }

  return (
    <div className={styles.splitRoot}>
      <div className={styles.stageWrap}>
        <PlayerStage
          tiles={tiles}
          focusedTileId={focusedTileId}
          maximizedTileId={maximizedTileId}
          backPlatform={tiles[0].platform}
          embedded
          bodyClassName={styles.gridBody}
          onFocusTile={focus}
          onCloseTile={removeTile}
        />
      </div>
    </div>
  );
}

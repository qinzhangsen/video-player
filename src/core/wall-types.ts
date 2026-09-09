/**
 * 视频墙的几何 / 排布类型。
 */

/** 画面在 slot 矩形内的填充模式:contain 留黑边 / stretch 撑满 */
export type VideoFitMode = 'contain' | 'stretch';

/** slotId 类型别名:实际就是 string */
export type SlotId = string;

/** A slot's position in CSS pixels. */
export interface SlotRect {
  slotId: SlotId;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

/** WallLayoutEngine 选项 */
export interface WallLayoutOptions {
  columns?: number;
  rows?: number;
  gap?: number;
  focusedSlotScale?: number;
  fitMode?: VideoFitMode;
  /** CSS grid-template-columns 风格的预设 */
  preset?: 'grid' | 'focus' | 'masonry';
  gridTemplateColumns?: readonly string[] | string;
  gridTemplateRows?: readonly string[] | string;
  gridTemplateAreas?: readonly string[] | string;
  gridAutoFlow?: 'row' | 'column' | 'row dense' | 'column dense';
}

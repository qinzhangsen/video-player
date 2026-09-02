import type { SlotId, SlotRect, WallLayoutOptions } from './wall-types';

export interface WallLayoutInput {
  width: number;
  height: number;
  slotIds: readonly SlotId[];
  gap?: number;
  focusedSlotId?: SlotId;
  layout?: WallLayoutOptions;
  slotAreas?: ReadonlyMap<SlotId, string>;
}

/**
 * The layout engine has no DOM or rendering dependency. This makes one set of
 * rects usable for WebGL drawing, DOM overlays, and pointer hit testing.
 */
export class WallLayoutEngine {
  compute(input: WallLayoutInput): Map<SlotId, SlotRect> {
    const width = Math.max(0, input.width);
    const height = Math.max(0, input.height);
    const options = input.layout ?? {};
    const gap = Math.max(0, options.gap ?? input.gap ?? 0);
    const result = new Map<SlotId, SlotRect>();

    if (input.focusedSlotId && input.slotIds.includes(input.focusedSlotId)) {
      for (const slotId of input.slotIds) {
        const visible = slotId === input.focusedSlotId;
        result.set(slotId, {
          slotId,
          x: 0,
          y: 0,
          width,
          height,
          visible,
        });
      }
      return result;
    }

    const count = input.slotIds.length;
    if (count === 0) return result;
    const preset = parsePreset(options.preset);
    const templateColumns = parseTrackList(options.gridTemplateColumns);
    const templateRows = parseTrackList(options.gridTemplateRows);
    let columns = Math.max(1, Math.floor(options.columns ?? preset?.columns ?? templateColumns?.length ?? Math.ceil(Math.sqrt(count))));
    let rows = Math.max(1, Math.floor(options.rows ?? preset?.rows ?? templateRows?.length ?? Math.ceil(count / columns)));
    if (options.gridAutoFlow === 'column' && count > columns * rows) columns = Math.ceil(count / rows);
    if (options.gridAutoFlow !== 'column' && count > columns * rows) rows = Math.ceil(count / columns);
    const columnSizes = resolveTracks(templateColumns, columns, width - gap * (columns - 1));
    const rowSizes = resolveTracks(templateRows, rows, height - gap * (rows - 1));
    const columnOffsets = offsets(columnSizes, gap);
    const rowOffsets = offsets(rowSizes, gap);

    const namedAreas = parseTemplateAreas(options.gridTemplateAreas);

    input.slotIds.forEach((slotId, index) => {
      const column = options.gridAutoFlow === 'column' ? Math.floor(index / rows) : index % columns;
      const row = options.gridAutoFlow === 'column' ? index % rows : Math.floor(index / columns);
      const namedArea = input.slotAreas?.get(slotId);
      const areaBounds = namedArea && namedAreas ? findArea(namedAreas, namedArea) : undefined;
      const areaColumn = areaBounds?.column ?? column;
      const areaRow = areaBounds?.row ?? row;
      const areaColumnSpan = areaBounds?.columnSpan ?? 1;
      const areaRowSpan = areaBounds?.rowSpan ?? 1;
      const areaWidth = columnSizes.slice(areaColumn, areaColumn + areaColumnSpan).reduce((sum, size) => sum + size, 0) + gap * (areaColumnSpan - 1);
      const areaHeight = rowSizes.slice(areaRow, areaRow + areaRowSpan).reduce((sum, size) => sum + size, 0) + gap * (areaRowSpan - 1);
      result.set(slotId, {
        slotId,
        x: columnOffsets[areaColumn] ?? 0,
        y: rowOffsets[areaRow] ?? 0,
        width: areaWidth,
        height: areaHeight,
        visible: true,
      });
    });
    return result;
  }
}

function parsePreset(value: string | undefined): { columns: number; rows: number } | undefined {
  if (!value) return undefined;
  const match = value.trim().match(/^(\d+)\s*[xX*]\s*(\d+)$/);
  if (!match) throw new Error(`Invalid wall layout preset "${value}"; expected e.g. "4x3"`);
  return { columns: Math.max(1, Number(match[1])), rows: Math.max(1, Number(match[2])) };
}

function parseTrackList(template: string | undefined): string[] | undefined {
  if (!template?.trim()) return undefined;
  const expanded: string[] = [];
  for (const token of template.trim().match(/repeat\(\s*(\d+)\s*,\s*([^)]*)\)|[^\s]+/g) ?? []) {
    const repeat = token.match(/^repeat\(\s*(\d+)\s*,\s*(.+)\)$/);
    if (repeat) {
      const repeatCount = Number(repeat[1] ?? 0);
      const repeatTrack = (repeat[2] ?? '1fr').trim();
      for (let i = 0; i < repeatCount; i += 1) expanded.push(repeatTrack);
    } else expanded.push(token);
  }
  return expanded.length > 0 ? expanded : undefined;
}

function resolveTracks(template: string[] | undefined, count: number, available: number): number[] {
  const safeAvailable = Math.max(0, available);
  const tracks = template ? [...template] : Array.from({ length: count }, () => '1fr');
  while (tracks.length < count) tracks.push('1fr');
  const active = tracks.slice(0, count);
  const fixed = active.map((track) => parseFixed(track, safeAvailable));
  const used = fixed.reduce((sum, value) => sum + value, 0);
  const frTotal = active.reduce((sum, track) => sum + parseFr(track), 0);
  const remaining = Math.max(0, safeAvailable - used);
  return active.map((track, index) => {
    const fixedSize = fixed[index] ?? 0;
    return fixedSize > 0 ? fixedSize : frTotal > 0 ? remaining * parseFr(track) / frTotal : remaining / count;
  });
}

function parseFr(track: string): number {
  const match = track.trim().match(/^([\d.]+)fr$/i);
  return match ? Math.max(0, Number(match[1])) : 0;
}

function parseFixed(track: string, available: number): number {
  const value = track.trim().toLowerCase();
  if (value.endsWith('px')) return Math.max(0, Number.parseFloat(value));
  if (value.endsWith('%')) return Math.max(0, available * Number.parseFloat(value) / 100);
  return 0;
}

function offsets(sizes: readonly number[], gap: number): number[] {
  let offset = 0;
  return sizes.map((size) => {
    const current = offset;
    offset += size + gap;
    return current;
  });
}

function parseTemplateAreas(rows: readonly string[] | undefined): string[][] | undefined {
  if (!rows || rows.length === 0) return undefined;
  const parsed = rows.map((row) => {
    const value = row.trim().replace(/^['"]|['"]$/g, '');
    return value.split(/\s+/).filter(Boolean);
  });
  const width = parsed[0]?.length ?? 0;
  return width > 0 && parsed.every((row) => row.length === width) ? parsed : undefined;
}

function findArea(rows: readonly string[][], name: string): { column: number; row: number; columnSpan: number; rowSpan: number } | undefined {
  const cells: Array<{ column: number; row: number }> = [];
  rows.forEach((row, rowIndex) => row.forEach((cell, columnIndex) => {
    if (cell === name) cells.push({ column: columnIndex, row: rowIndex });
  }));
  if (cells.length === 0) return undefined;
  const minColumn = Math.min(...cells.map((cell) => cell.column));
  const maxColumn = Math.max(...cells.map((cell) => cell.column));
  const minRow = Math.min(...cells.map((cell) => cell.row));
  const maxRow = Math.max(...cells.map((cell) => cell.row));
  const expected = (maxColumn - minColumn + 1) * (maxRow - minRow + 1);
  if (expected !== cells.length) return undefined;
  return { column: minColumn, row: minRow, columnSpan: maxColumn - minColumn + 1, rowSpan: maxRow - minRow + 1 };
}

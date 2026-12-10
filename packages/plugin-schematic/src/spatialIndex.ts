/**
 * Lightweight, 100% MIT Sort-Tile-Recursive (STR) 2D R-Tree for O(log N) viewport culling
 * and sub-millisecond node/port/edge hit-testing on the schematic canvas.
 */

export interface BBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface SpatialItem<T> extends BBox {
  readonly data: T;
}

interface RTreeNode<T> {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  readonly leaf: boolean;
  readonly children: Array<RTreeNode<T> | SpatialItem<T>>;
}

export function bboxesIntersect(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function calcNodeBBox<T>(children: ReadonlyArray<BBox>): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const child of children) {
    if (child.minX < minX) minX = child.minX;
    if (child.minY < minY) minY = child.minY;
    if (child.maxX > maxX) maxX = child.maxX;
    if (child.maxY > maxY) maxY = child.maxY;
  }
  return { minX, minY, maxX, maxY };
}

export class SpatialIndex2D<T> {
  private readonly maxEntries: number;
  private root: RTreeNode<T> | undefined;
  private count = 0;

  constructor(maxEntries = 9) {
    this.maxEntries = Math.max(4, maxEntries);
  }

  get size(): number {
    return this.count;
  }

  clear(): void {
    this.root = undefined;
    this.count = 0;
  }

  /** Bulk-loads items using Sort-Tile-Recursive (STR) bottom-up packing in O(N log N). */
  load(items: ReadonlyArray<SpatialItem<T>>): void {
    this.clear();
    if (items.length === 0) return;
    this.count = items.length;

    let level: Array<RTreeNode<T>> = this.packLevel(items, true);
    while (level.length > 1) {
      level = this.packLevel(level, false);
    }
    this.root = level[0];
  }

  private packLevel(
    entries: ReadonlyArray<RTreeNode<T> | SpatialItem<T>>,
    leaf: boolean,
  ): Array<RTreeNode<T>> {
    const M = this.maxEntries;
    if (entries.length <= M) {
      const box = calcNodeBBox(entries);
      return [{ ...box, leaf, children: [...entries] }];
    }

    const sortedX = [...entries].sort(
      (a, b) => (a.minX + a.maxX) * 0.5 - (b.minX + b.maxX) * 0.5,
    );
    const numLeaves = Math.ceil(sortedX.length / M);
    const sliceCount = Math.ceil(Math.sqrt(numLeaves));
    const sliceSize = sliceCount * M;

    const nodes: Array<RTreeNode<T>> = [];
    for (let i = 0; i < sortedX.length; i += sliceSize) {
      const slice = sortedX.slice(i, i + sliceSize);
      slice.sort((a, b) => (a.minY + a.maxY) * 0.5 - (b.minY + b.maxY) * 0.5);
      for (let j = 0; j < slice.length; j += M) {
        const chunk = slice.slice(j, j + M);
        const box = calcNodeBBox(chunk);
        nodes.push({ ...box, leaf, children: chunk });
      }
    }
    return nodes;
  }

  /** Returns all items whose bounding boxes intersect `query`. */
  search(query: BBox): SpatialItem<T>[] {
    const out: SpatialItem<T>[] = [];
    if (!this.root || !bboxesIntersect(this.root, query)) return out;

    const stack: Array<RTreeNode<T>> = [this.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.leaf) {
        for (const child of node.children as SpatialItem<T>[]) {
          if (bboxesIntersect(child, query)) {
            out.push(child);
          }
        }
      } else {
        for (const child of node.children as RTreeNode<T>[]) {
          if (bboxesIntersect(child, query)) {
            stack.push(child);
          }
        }
      }
    }
    return out;
  }

  /** Returns all items covering point `(x, y)` inflated by `pad` pixels. */
  hitTestPoint(x: number, y: number, pad = 0): SpatialItem<T>[] {
    return this.search({
      minX: x - pad,
      minY: y - pad,
      maxX: x + pad,
      maxY: y + pad,
    });
  }
}

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

/** Exact Euclidean distance from `(px, py)` to the closest segment of `points`. */
export function distancePointToPolyline(
  px: number,
  py: number,
  points: ReadonlyArray<Point2D>,
): number {
  if (points.length === 0) return Infinity;
  if (points.length === 1) {
    return Math.hypot(px - points[0]!.x, py - points[0]!.y);
  }
  let best = Infinity;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 0) {
      t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq));
    }
    const projX = a.x + t * dx;
    const projY = a.y + t * dy;
    const dist = Math.hypot(px - projX, py - projY);
    if (dist < best) best = dist;
  }
  return best;
}

/**
 * Directory force layout with deterministic file placement (D2, D3).
 *
 * Only directories are simulated (layout-physics.ts). Files sit on a
 * golden-angle spiral around their directory: file i (in insertion order) at
 * radius FILE_SPACING * sqrt(i + 0.5) and angle i * GOLDEN_ANGLE, so every file
 * lies inside the disc FILE_SPACING * sqrt(fileCount) + NODE_RADIUS.
 *
 * Determinism: starting offsets come from an FNV-1a hash of the path, never
 * Math.random(). `rebuild(paths)` resets every slot, velocity and sleep
 * counter and adds paths in sorted order, so the same alive set always gives
 * the same positions whatever the layout held before.
 *
 * Positions live in typed arrays with free lists; tick() allocates nothing.
 */

import { DirectoryBodies, FILE_SPACING, GOLDEN_ANGLE, NODE_RADIUS, grow, type DirectoryTree } from './layout-physics.js';

export { DAMPING, FILE_SPACING, GAP, GOLDEN_ANGLE, NODE_RADIUS, hash32 } from './layout-physics.js';

export const DEFAULT_SETTLE_TICKS = 300;

export function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function byCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class Layout implements DirectoryTree {
  // Directory slots. Slot 0 is the root ('').
  private dirCap = 0;
  private dirPath: string[] = [];
  private dirParent = new Int32Array(0);
  private dirAlive = new Uint8Array(0);
  private dirChildren: number[][] = [];
  private dirFiles: number[][] = [];
  private dirFree: number[] = [];
  private dirIndex = new Map<string, number>();
  private worldX = new Float64Array(0);
  private worldY = new Float64Array(0);
  private readonly bodies = new DirectoryBodies();

  // File slots.
  private fileCap = 0;
  private filePathList: string[] = [];
  private fileDir = new Int32Array(0);
  private fileAliveFlags = new Uint8Array(0);
  private fileFree: number[] = [];
  private fileIndex = new Map<string, number>();

  // Alive directories in BFS order (parents before children), rebuilt when the tree changes.
  private order = new Int32Array(0);
  private orderLength = 0;
  private orderDirty = true;

  private filePos = new Float32Array(0);
  private dirPos = new Float32Array(0);
  private edgeBuf = new Uint32Array(0);

  constructor() {
    this.reset();
  }

  /** The largest directory speed in the last tick. */
  get maxSpeed(): number {
    return this.bodies.maxSpeed;
  }

  get directoryCapacity(): number {
    return this.dirCap;
  }

  get fileCapacity(): number {
    return this.fileCap;
  }

  get fileCount(): number {
    return this.fileIndex.size;
  }

  get directoryCount(): number {
    return this.dirIndex.size;
  }

  isDirectoryAlive(slot: number): boolean {
    return this.dirAlive[slot] === 1;
  }

  isFileAlive(slot: number): boolean {
    return this.fileAliveFlags[slot] === 1;
  }

  directoryPath(slot: number): string {
    return this.dirPath[slot];
  }

  filePath(slot: number): string {
    return this.filePathList[slot];
  }

  fileDirectory(slot: number): number {
    return this.fileDir[slot];
  }

  directoryIndexOf(path: string): number {
    return this.dirIndex.get(path) ?? -1;
  }

  fileIndexOf(path: string): number {
    return this.fileIndex.get(path) ?? -1;
  }

  /** Parent slot of a directory (-1 for the root). */
  directoryParent(slot: number): number {
    return this.dirParent[slot];
  }

  childrenOf(slot: number): readonly number[] {
    return this.dirChildren[slot];
  }

  isAsleep(path: string): boolean {
    const slot = this.directoryIndexOf(path);
    return slot !== -1 && this.bodies.asleep[slot] === 1;
  }

  /** FILE_SPACING * sqrt(fileCount) + NODE_RADIUS: the disc the directory's files occupy. */
  discRadius(slot: number): number {
    return FILE_SPACING * Math.sqrt(this.dirFiles[slot].length) + NODE_RADIUS;
  }

  /** World center and radius of the circle that encloses the directory's whole subtree. */
  subtreeCircle(slot: number): { x: number; y: number; r: number } {
    const b = this.bodies;
    return { x: this.worldX[slot] + b.cenX[slot], y: this.worldY[slot] + b.cenY[slot], r: b.extent[slot] };
  }

  /** Clears everything except the root and resets the slot allocators. */
  reset(): void {
    this.dirCap = 0;
    this.dirPath = [];
    this.dirChildren = [];
    this.dirFiles = [];
    this.dirFree = [];
    this.dirIndex.clear();
    this.dirAlive.fill(0);
    this.fileCap = 0;
    this.filePathList = [];
    this.fileFree = [];
    this.fileIndex.clear();
    this.fileAliveFlags.fill(0);
    this.orderDirty = true;
    this.bodies.maxSpeed = 0;
    this.allocDirectory('', -1);
  }

  /**
   * Replaces the tree with `filePaths` (added in sorted order), seeds every
   * position and runs `ticks` settle ticks. The result depends only on the set of paths.
   */
  rebuild(filePaths: Iterable<string>, ticks = DEFAULT_SETTLE_TICKS): void {
    this.reset();
    for (const path of [...filePaths].sort(byCodeUnits)) this.addFile(path);
    this.coldReset();
    this.settle(ticks);
  }

  addDirectory(path: string): number {
    const existing = this.dirIndex.get(path);
    if (existing !== undefined) return existing;
    const parent = this.addDirectory(parentPath(path));
    const slot = this.allocDirectory(path, parent);
    this.bodies.seedOffset(this, slot, path);
    this.worldX[slot] = this.worldX[parent] + this.bodies.offX[slot];
    this.worldY[slot] = this.worldY[parent] + this.bodies.offY[slot];
    this.bodies.wakeAround(this, parent);
    return slot;
  }

  /** Removes the directory, its whole subtree and its files, then prunes empty ancestors. */
  removeDirectory(path: string): void {
    const slot = this.dirIndex.get(path);
    if (slot === undefined || slot === 0) return;
    const parent = this.dirParent[slot];
    this.freeSubtree(slot);
    this.bodies.wakeAround(this, parent);
    this.pruneEmpty(parent);
  }

  addFile(path: string): number {
    const existing = this.fileIndex.get(path);
    if (existing !== undefined) return existing;
    const dir = this.addDirectory(parentPath(path));
    let slot = this.fileFree.pop();
    if (slot === undefined) {
      slot = this.fileCap++;
      this.fileDir = grow(this.fileDir, this.fileCap);
      this.fileAliveFlags = grow(this.fileAliveFlags, this.fileCap);
    }
    this.filePathList[slot] = path;
    this.fileDir[slot] = dir;
    this.fileAliveFlags[slot] = 1;
    this.fileIndex.set(path, slot);
    this.dirFiles[dir].push(slot);
    this.bodies.wakeAround(this, dir);
    return slot;
  }

  removeFile(path: string): void {
    const slot = this.fileIndex.get(path);
    if (slot === undefined) return;
    const dir = this.fileDir[slot];
    const files = this.dirFiles[dir];
    // Splice keeps insertion order, so every remaining file stays inside the disc.
    files.splice(files.indexOf(slot), 1);
    this.fileIndex.delete(path);
    this.fileAliveFlags[slot] = 0;
    this.fileFree.push(slot);
    this.bodies.wakeAround(this, dir);
    this.pruneEmpty(dir);
  }

  /** Seeds every directory at its hashed angle and rest length, with zero velocity, all awake. */
  coldReset(): void {
    this.rebuildOrder();
    this.bodies.seedExtents(this, this.order, this.orderLength);
    for (let k = 1; k < this.orderLength; k++) {
      const slot = this.order[k];
      this.bodies.velX[slot] = 0;
      this.bodies.velY[slot] = 0;
      this.bodies.wake(slot);
      this.bodies.seedOffset(this, slot, this.dirPath[slot]);
    }
    this.updateWorld();
  }

  settle(ticks = DEFAULT_SETTLE_TICKS): void {
    for (let i = 0; i < ticks; i++) this.tick();
  }

  tick(): void {
    if (this.orderDirty) this.rebuildOrder();
    this.bodies.step(this, this.order, this.orderLength);
    this.updateWorld();
  }

  /** World x, y per directory slot (dead slots hold 0). Reuses one buffer. */
  directoryPositions(): Float32Array {
    if (this.dirPos.length < this.dirCap * 2) this.dirPos = new Float32Array(this.dirCap * 4);
    const out = this.dirPos;
    for (let s = 0; s < this.dirCap; s++) {
      out[s * 2] = this.dirAlive[s] ? this.worldX[s] : 0;
      out[s * 2 + 1] = this.dirAlive[s] ? this.worldY[s] : 0;
    }
    return out.subarray(0, this.dirCap * 2);
  }

  /** World x, y per file slot (dead slots hold 0). Reuses one buffer. */
  filePositions(): Float32Array {
    if (this.orderDirty) this.rebuildOrder();
    if (this.filePos.length < this.fileCap * 2) this.filePos = new Float32Array(this.fileCap * 4);
    const out = this.filePos;
    out.fill(0, 0, this.fileCap * 2);
    for (let k = 0; k < this.orderLength; k++) {
      const dir = this.order[k];
      const files = this.dirFiles[dir];
      const cx = this.worldX[dir];
      const cy = this.worldY[dir];
      for (let i = 0; i < files.length; i++) {
        const r = FILE_SPACING * Math.sqrt(i + 0.5);
        const angle = i * GOLDEN_ANGLE;
        out[files[i] * 2] = cx + r * Math.cos(angle);
        out[files[i] * 2 + 1] = cy + r * Math.sin(angle);
      }
    }
    return out.subarray(0, this.fileCap * 2);
  }

  /** Child slot, parent slot pairs for every alive non-root directory. */
  edges(): Uint32Array {
    if (this.orderDirty) this.rebuildOrder();
    const count = Math.max(0, this.orderLength - 1);
    if (this.edgeBuf.length < count * 2) this.edgeBuf = new Uint32Array(count * 4);
    for (let k = 1; k < this.orderLength; k++) {
      const s = this.order[k];
      this.edgeBuf[(k - 1) * 2] = s;
      this.edgeBuf[(k - 1) * 2 + 1] = this.dirParent[s];
    }
    return this.edgeBuf.subarray(0, count * 2);
  }

  /** Bounding box of every directory disc in the tree, or in the subtree at `path`. */
  bounds(path?: string): Bounds {
    const root = path === undefined ? 0 : this.directoryIndexOf(path);
    if (root === -1) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    const box: Bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    const stack = [root];
    while (stack.length > 0) {
      const s = stack.pop() as number;
      const r = this.discRadius(s);
      box.minX = Math.min(box.minX, this.worldX[s] - r);
      box.minY = Math.min(box.minY, this.worldY[s] - r);
      box.maxX = Math.max(box.maxX, this.worldX[s] + r);
      box.maxY = Math.max(box.maxY, this.worldY[s] + r);
      stack.push(...this.dirChildren[s]);
    }
    return box;
  }

  private allocDirectory(path: string, parent: number): number {
    let slot = this.dirFree.pop();
    if (slot === undefined) {
      slot = this.dirCap++;
      this.dirParent = grow(this.dirParent, this.dirCap);
      this.dirAlive = grow(this.dirAlive, this.dirCap);
      this.worldX = grow(this.worldX, this.dirCap);
      this.worldY = grow(this.worldY, this.dirCap);
      this.bodies.ensureCapacity(this.dirCap);
    }
    this.dirPath[slot] = path;
    this.dirParent[slot] = parent;
    this.dirAlive[slot] = 1;
    this.dirChildren[slot] = [];
    this.dirFiles[slot] = [];
    this.worldX[slot] = parent === -1 ? 0 : this.worldX[parent];
    this.worldY[slot] = parent === -1 ? 0 : this.worldY[parent];
    this.bodies.resetBody(slot);
    this.dirIndex.set(path, slot);
    if (parent !== -1) this.dirChildren[parent].push(slot);
    this.orderDirty = true;
    return slot;
  }

  private freeSubtree(slot: number): void {
    for (const child of [...this.dirChildren[slot]]) this.freeSubtree(child);
    for (const file of this.dirFiles[slot]) {
      this.fileIndex.delete(this.filePathList[file]);
      this.fileAliveFlags[file] = 0;
      this.fileFree.push(file);
    }
    const parent = this.dirParent[slot];
    if (parent !== -1) {
      const siblings = this.dirChildren[parent];
      siblings.splice(siblings.indexOf(slot), 1);
    }
    this.dirIndex.delete(this.dirPath[slot]);
    this.dirAlive[slot] = 0;
    this.dirChildren[slot] = [];
    this.dirFiles[slot] = [];
    this.dirFree.push(slot);
    this.orderDirty = true;
  }

  /** Removes `slot` and each ancestor whose subtree holds no files. Never removes the root. */
  private pruneEmpty(slot: number): void {
    let s = slot;
    while (s > 0 && this.dirFiles[s].length === 0 && this.dirChildren[s].length === 0) {
      const parent = this.dirParent[s];
      this.freeSubtree(s);
      this.bodies.wakeAround(this, parent);
      s = parent;
    }
  }

  private rebuildOrder(): void {
    this.order = grow(this.order, this.dirCap);
    let head = 0;
    let tail = 0;
    this.order[tail++] = 0;
    while (head < tail) {
      const children = this.dirChildren[this.order[head++]];
      for (let i = 0; i < children.length; i++) this.order[tail++] = children[i];
    }
    this.orderLength = tail;
    this.orderDirty = false;
  }

  private updateWorld(): void {
    this.worldX[0] = 0;
    this.worldY[0] = 0;
    for (let k = 1; k < this.orderLength; k++) {
      const s = this.order[k];
      const p = this.dirParent[s];
      this.worldX[s] = this.worldX[p] + this.bodies.offX[s];
      this.worldY[s] = this.worldY[p] + this.bodies.offY[s];
    }
  }
}

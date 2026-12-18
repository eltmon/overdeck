/**
 * The physics of the directory layout (D2): per-directory bodies in typed
 * arrays, and one simulation step.
 *
 * Each directory stores its offset from its parent, so moving a directory
 * carries its whole subtree. Each subtree also has an enclosing circle (center
 * relative to the node, radius `extent`), rebuilt bottom-up every step.
 * - Siblings collide on their subtree circles: a strong force inside
 *   E(a) + E(b) + GAP, then one inelastic projection pass that removes the
 *   remaining overlap without adding energy; beyond contact a soft k/d^2
 *   repulsion spreads them.
 * - A spring holds each child's subtree circle in a band around its parent:
 *   no closer than disc(parent) + E(child) + GAP, and no farther than the
 *   parent's crowd radius, the disc its children pack into. Inside the band
 *   there is no pull, so a crowd of siblings is never squeezed into overlap.
 * - Velocity damping 0.85. A body sleeps after 30 ticks under 0.01 units per
 *   tick, and wakes when its subtree changes or its circle moves.
 *
 * step() allocates nothing.
 */

export const GOLDEN_ANGLE = 2.39996;
export const FILE_SPACING = 1;
export const NODE_RADIUS = 1;
export const GAP = 1.5;
export const DAMPING = 0.85;

const SPRING_K = 0.05;
const COLLIDE_K = 0.5;
const REPEL_K = 0.05;
const CROWD_PACKING = 1.3;
const MAX_STEP = 4;
const SLEEP_SPEED = 0.01;
const SLEEP_TICKS = 30;
const EXTENT_WAKE_DELTA = 0.01;

/** FNV-1a over the UTF-16 code units of `text`, as an unsigned 32-bit integer. */
export function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function grow<T extends Float64Array | Float32Array | Int32Array | Uint32Array | Uint8Array | Uint16Array>(array: T, size: number): T {
  if (array.length >= size) return array;
  const next = new (array.constructor as new (n: number) => T)(Math.max(size, array.length * 2));
  next.set(array);
  return next;
}

/** The tree structure the bodies move in. */
export interface DirectoryTree {
  childrenOf(slot: number): readonly number[];
  directoryParent(slot: number): number;
  discRadius(slot: number): number;
}

export class DirectoryBodies {
  offX = new Float64Array(0);
  offY = new Float64Array(0);
  velX = new Float64Array(0);
  velY = new Float64Array(0);
  /** Radius of the subtree's enclosing circle. */
  extent = new Float64Array(0);
  /** Center of the subtree's enclosing circle, relative to the node. */
  cenX = new Float64Array(0);
  cenY = new Float64Array(0);
  /** Radius of the disc the directory's children pack into. */
  crowd = new Float64Array(0);
  calmTicks = new Uint16Array(0);
  asleep = new Uint8Array(0);
  /** The largest body speed in the last step. */
  maxSpeed = 0;

  ensureCapacity(cap: number): void {
    this.offX = grow(this.offX, cap);
    this.offY = grow(this.offY, cap);
    this.velX = grow(this.velX, cap);
    this.velY = grow(this.velY, cap);
    this.extent = grow(this.extent, cap);
    this.cenX = grow(this.cenX, cap);
    this.cenY = grow(this.cenY, cap);
    this.crowd = grow(this.crowd, cap);
    this.calmTicks = grow(this.calmTicks, cap);
    this.asleep = grow(this.asleep, cap);
  }

  /** A fresh body: no offset, no velocity, awake. */
  resetBody(slot: number): void {
    this.offX[slot] = 0;
    this.offY[slot] = 0;
    this.velX[slot] = 0;
    this.velY[slot] = 0;
    this.extent[slot] = NODE_RADIUS;
    this.cenX[slot] = 0;
    this.cenY[slot] = 0;
    this.crowd[slot] = 0;
    this.wake(slot);
  }

  wake(slot: number): void {
    this.asleep[slot] = 0;
    this.calmTicks[slot] = 0;
  }

  /** Wakes a directory, its children, and every ancestor with its siblings. */
  wakeAround(tree: DirectoryTree, slot: number): void {
    if (slot < 0) return;
    this.wakeChildren(tree, slot);
    for (let s = slot; s >= 0; s = tree.directoryParent(s)) {
      this.wake(s);
      const parent = tree.directoryParent(s);
      if (parent >= 0) this.wakeChildren(tree, parent);
    }
  }

  /** D3: the offset at the path's hashed angle and the rest length disc(parent) + E + GAP. */
  seedOffset(tree: DirectoryTree, slot: number, path: string): void {
    const parent = tree.directoryParent(slot);
    if (parent < 0) return;
    const angle = (hash32(path) / 0x100000000) * Math.PI * 2;
    const rest = tree.discRadius(parent) + this.extent[slot] + GAP;
    this.offX[slot] = Math.cos(angle) * rest;
    this.offY[slot] = Math.sin(angle) * rest;
  }

  /**
   * Seed extents bottom-up (`order` lists parents before children), before
   * any offsets exist: the larger of the D2 area estimate
   * sqrt(disc^2 + sum E(child)^2) * 1.15 and about disc + E(child) for chains.
   */
  seedExtents(tree: DirectoryTree, order: Int32Array, count: number): void {
    for (let k = count - 1; k >= 0; k--) {
      const s = order[k];
      const disc = tree.discRadius(s);
      const children = tree.childrenOf(s);
      let sum = disc * disc;
      let chain = disc;
      for (let i = 0; i < children.length; i++) {
        const e = this.extent[children[i]];
        sum += e * e;
        chain = Math.max(chain, disc + GAP / 2 + e);
      }
      this.extent[s] = children.length === 0 ? disc : Math.max(Math.sqrt(sum) * 1.15, chain);
      this.cenX[s] = 0;
      this.cenY[s] = 0;
      this.crowd[s] = this.crowdRadius(tree, s);
    }
  }

  /** One simulation step over the directories in `order` (parents before children). */
  step(tree: DirectoryTree, order: Int32Array, count: number): void {
    this.updateCircles(tree, order, count);
    for (let k = 0; k < count; k++) this.applyForces(tree, order[k]);

    for (let k = 1; k < count; k++) {
      const s = order[k];
      if (this.asleep[s] === 1) continue;
      let vx = this.velX[s] * DAMPING;
      let vy = this.velY[s] * DAMPING;
      const speed = Math.sqrt(vx * vx + vy * vy);
      if (speed > MAX_STEP) {
        vx *= MAX_STEP / speed;
        vy *= MAX_STEP / speed;
      }
      this.velX[s] = vx;
      this.velY[s] = vy;
      this.offX[s] += vx;
      this.offY[s] += vy;
    }

    for (let k = 0; k < count; k++) this.collide(tree.childrenOf(order[k]));

    let maxSpeed = 0;
    for (let k = 1; k < count; k++) {
      const s = order[k];
      if (this.asleep[s] === 1) continue;
      const speed = Math.sqrt(this.velX[s] * this.velX[s] + this.velY[s] * this.velY[s]);
      if (speed > maxSpeed) maxSpeed = speed;
      if (speed >= SLEEP_SPEED) {
        this.calmTicks[s] = 0;
      } else if (++this.calmTicks[s] >= SLEEP_TICKS) {
        this.asleep[s] = 1;
        this.velX[s] = 0;
        this.velY[s] = 0;
      }
    }
    this.maxSpeed = maxSpeed;
  }

  private wakeChildren(tree: DirectoryTree, slot: number): void {
    const children = tree.childrenOf(slot);
    for (let i = 0; i < children.length; i++) this.wake(children[i]);
  }

  /** disc + GAP + CROWD_PACKING * sqrt(sum (E(child) + GAP / 2)^2). */
  private crowdRadius(tree: DirectoryTree, slot: number): number {
    const children = tree.childrenOf(slot);
    let sum = 0;
    for (let i = 0; i < children.length; i++) {
      const r = this.extent[children[i]] + GAP / 2;
      sum += r * r;
    }
    return tree.discRadius(slot) + GAP + CROWD_PACKING * Math.sqrt(sum);
  }

  /**
   * Rebuilds each subtree circle bottom-up: start from the node's own disc and
   * grow to take in each child's circle in turn (the smallest circle around
   * two circles). The center moves toward the children, so a chain of
   * single-child directories grows by about one child radius per level
   * instead of doubling, as a node-centered circle would. A body whose circle
   * changed wakes with its siblings.
   */
  private updateCircles(tree: DirectoryTree, order: Int32Array, count: number): void {
    for (let k = count - 1; k >= 0; k--) {
      const s = order[k];
      this.crowd[s] = this.crowdRadius(tree, s);
      const children = tree.childrenOf(s);
      let cx = 0;
      let cy = 0;
      let r = tree.discRadius(s);
      for (let i = 0; i < children.length; i++) {
        const c = children[i];
        const ox = this.offX[c] + this.cenX[c];
        const oy = this.offY[c] + this.cenY[c];
        const rc = this.extent[c];
        const dx = ox - cx;
        const dy = oy - cy;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d + rc <= r) continue;
        if (d + r <= rc) {
          cx = ox;
          cy = oy;
          r = rc;
          continue;
        }
        const next = (d + r + rc) / 2;
        cx += (dx / d) * (next - r);
        cy += (dy / d) * (next - r);
        r = next;
      }
      const before = this.extent[s];
      this.cenX[s] = cx;
      this.cenY[s] = cy;
      this.extent[s] = r;
      if (Math.abs(r - before) > EXTENT_WAKE_DELTA) {
        const parent = tree.directoryParent(s);
        if (parent >= 0) this.wakeChildren(tree, parent);
        this.wake(s);
      }
    }
  }

  /** The band spring on each child of `parent`, and collision or soft repulsion between them. */
  private applyForces(tree: DirectoryTree, parent: number): void {
    const children = tree.childrenOf(parent);
    const disc = tree.discRadius(parent);
    for (let i = 0; i < children.length; i++) {
      const a = children[i];
      if (this.asleep[a] === 0) {
        const ax = this.offX[a] + this.cenX[a];
        const ay = this.offY[a] + this.cenY[a];
        const d = Math.sqrt(ax * ax + ay * ay) || 1e-9;
        const inner = disc + this.extent[a] + GAP;
        const outer = Math.max(inner, this.crowd[parent] - this.extent[a]);
        const f = d < inner ? (inner - d) * SPRING_K : d > outer ? (outer - d) * SPRING_K : 0;
        this.velX[a] += (ax / d) * f;
        this.velY[a] += (ay / d) * f;
      }
      for (let j = i + 1; j < children.length; j++) {
        const b = children[j];
        const sleepA = this.asleep[a] === 1;
        const sleepB = this.asleep[b] === 1;
        if (sleepA && sleepB) continue;
        let dx = this.offX[a] + this.cenX[a] - this.offX[b] - this.cenX[b];
        let dy = this.offY[a] + this.cenY[a] - this.offY[b] - this.cenY[b];
        let d = Math.sqrt(dx * dx + dy * dy);
        if (d < 1e-9) {
          dx = Math.cos((i + j) * GOLDEN_ANGLE);
          dy = Math.sin((i + j) * GOLDEN_ANGLE);
          d = 1e-9;
        }
        const contact = this.extent[a] + this.extent[b] + GAP;
        const f = d < contact ? (contact - d) * COLLIDE_K : REPEL_K / (d * d);
        const ux = dx / d;
        const uy = dy / d;
        const shareA = sleepA ? 0 : sleepB ? 1 : 0.5;
        this.velX[a] += ux * f * shareA;
        this.velY[a] += uy * f * shareA;
        this.velX[b] -= ux * f * (1 - shareA);
        this.velY[b] -= uy * f * (1 - shareA);
      }
    }
  }

  /**
   * Siblings whose subtree circles are closer than E(a) + E(b) + GAP are pushed
   * apart along the line between them, and the part of their relative velocity
   * that closes the gap is removed. The contact is inelastic, so it adds no
   * energy and a packed crowd comes to rest.
   */
  private collide(children: readonly number[]): void {
    for (let i = 0; i < children.length; i++) {
      const a = children[i];
      for (let j = i + 1; j < children.length; j++) {
        const b = children[j];
        const sleepA = this.asleep[a] === 1;
        const sleepB = this.asleep[b] === 1;
        if (sleepA && sleepB) continue;
        let dx = this.offX[a] + this.cenX[a] - this.offX[b] - this.cenX[b];
        let dy = this.offY[a] + this.cenY[a] - this.offY[b] - this.cenY[b];
        let d = Math.sqrt(dx * dx + dy * dy);
        if (d < 1e-9) {
          dx = Math.cos((i + j) * GOLDEN_ANGLE);
          dy = Math.sin((i + j) * GOLDEN_ANGLE);
          d = 1;
        }
        const overlap = this.extent[a] + this.extent[b] + GAP - d;
        if (overlap <= 0) continue;
        const ux = dx / d;
        const uy = dy / d;
        const shareA = sleepA ? 0 : sleepB ? 1 : 0.5;
        this.offX[a] += ux * overlap * shareA;
        this.offY[a] += uy * overlap * shareA;
        this.offX[b] -= ux * overlap * (1 - shareA);
        this.offY[b] -= uy * overlap * (1 - shareA);
        const closing = (this.velX[a] - this.velX[b]) * ux + (this.velY[a] - this.velY[b]) * uy;
        if (closing < 0) {
          this.velX[a] -= ux * closing * shareA;
          this.velY[a] -= uy * closing * shareA;
          this.velX[b] += ux * closing * (1 - shareA);
          this.velY[b] += uy * closing * (1 - shareA);
        }
      }
    }
  }
}

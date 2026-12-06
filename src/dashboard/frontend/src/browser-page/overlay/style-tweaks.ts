// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/PickPreload.ts @ 0ac6e29b50
//
// PAN-6040 (browser P4, WI-7): live style tweaks on the selected elements
// (FR-6). From t3code: `setStyleForSelected` (inline `!important`, the
// first change of a property records the computed value as previousValue),
// the per-property baselines `removeSelected` restores, and
// `syncStyleControls`' seeding (`gap: normal` reads as `0px`). Adaptations:
// changes are recorded per property, not per element, because the Style
// panel sets one value on every selected element; `border-width` also sets
// `border-style: solid`; a null value restores one property; reset and
// teardown restore each element's original `style` attribute text exactly;
// every reported value is cut to the contract's 200 characters.
import type {
  BrowserDesignStyleChange,
  BrowserDesignStyleProperty,
  BrowserDesignStyleSeed,
} from '@overdeck/contracts';

/** The Style panel's properties (`BrowserDesignStyleProperty`), in panel order. */
export const STYLE_PROPERTIES: ReadonlyArray<BrowserDesignStyleProperty> = [
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'color',
  'background-color',
  'opacity',
  'border-radius',
  'border-color',
  'border-width',
  'width',
  'height',
  'padding',
  'margin',
  'gap',
];

/** `BrowserDesignStyleChange` and `styleSeed` values are at most this long. */
export const STYLE_VALUE_MAX_LENGTH = 200;

const clampValue = (value: string): string => value.slice(0, STYLE_VALUE_MAX_LENGTH);

type Styled = Element & ElementCSSInlineStyle;

const isStyled = (element: Element): element is Styled =>
  element instanceof HTMLElement || element instanceof SVGElement;

function computedValue(element: Element, property: string): string {
  const value = getComputedStyle(element).getPropertyValue(property).trim();
  return property === 'gap' && value === 'normal' ? '0px' : value;
}

interface Baseline {
  readonly value: string;
  readonly priority: string;
}

export interface StyleTweaks {
  /** Sets `property` on every element, or with null restores it on every element that has it. */
  set(elements: ReadonlyArray<Element>, property: BrowserDesignStyleProperty, value: string | null): void;
  /** Restores one element's original `style` attribute (it left the selection). */
  restore(element: Element): void;
  /** Restores every changed element. */
  resetAll(): void;
  changes(): BrowserDesignStyleChange[];
  /** The element's computed value of every Style panel property. */
  seed(element: Element): BrowserDesignStyleSeed;
}

export function createStyleTweaks(): StyleTweaks {
  /** Each touched element's `style` attribute text before the first change (null: none). */
  const originals = new Map<Styled, string | null>();
  /** Per element, each touched inline property's value and priority before the first change. */
  const baselines = new Map<Styled, Map<string, Baseline>>();
  const changes = new Map<BrowserDesignStyleProperty, { previousValue: string; value: string }>();

  const apply = (element: Styled, property: string, value: string): void => {
    if (!originals.has(element)) originals.set(element, element.getAttribute('style'));
    let properties = baselines.get(element);
    if (!properties) baselines.set(element, (properties = new Map()));
    if (!properties.has(property)) {
      properties.set(property, {
        value: element.style.getPropertyValue(property),
        priority: element.style.getPropertyPriority(property),
      });
    }
    element.style.setProperty(property, value, 'important');
  };

  const unapply = (element: Styled, property: string): void => {
    const baseline = baselines.get(element)?.get(property);
    if (!baseline) return;
    if (baseline.value) element.style.setProperty(property, baseline.value, baseline.priority);
    else element.style.removeProperty(property);
    baselines.get(element)?.delete(property);
  };

  const restoreOriginal = (element: Styled): void => {
    const original = originals.get(element);
    if (original === undefined) return;
    if (original === null) element.removeAttribute('style');
    else element.setAttribute('style', original);
    originals.delete(element);
    baselines.delete(element);
  };

  /** A property no element still carries is no longer a change. */
  const pruneChanges = (): void => {
    for (const property of changes.keys()) {
      const carried = Array.from(baselines.values()).some((properties) => properties.has(property));
      if (!carried) changes.delete(property);
    }
  };

  return {
    set(elements, property, value) {
      const styled = elements.filter(isStyled);
      if (value === null) {
        for (const element of baselines.keys()) {
          unapply(element, property);
          if (property === 'border-width') unapply(element, 'border-style');
        }
        changes.delete(property);
        return;
      }
      const first = styled[0];
      if (!first) return;
      const previousValue = changes.get(property)?.previousValue ?? clampValue(computedValue(first, property));
      for (const element of styled) {
        apply(element, property, value);
        if (property === 'border-width') apply(element, 'border-style', 'solid');
      }
      changes.set(property, { previousValue, value: clampValue(value) });
    },
    restore(element) {
      if (!isStyled(element)) return;
      restoreOriginal(element);
      pruneChanges();
    },
    resetAll() {
      for (const element of Array.from(originals.keys())) restoreOriginal(element);
      changes.clear();
    },
    changes() {
      return Array.from(changes, ([property, change]) => ({ property, ...change }));
    },
    seed(element) {
      const seed = {} as Record<BrowserDesignStyleProperty, string>;
      for (const property of STYLE_PROPERTIES) seed[property] = clampValue(computedValue(element, property));
      return seed;
    },
  };
}

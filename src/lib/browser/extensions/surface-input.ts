/**
 * Input on an extension surface (PAN-6048 §5.10): the `/ws/browser-extension` socket's `mouse`,
 * `wheel`, `key` and `text` messages (the `BrowserStreamInput` schemas) become CDP `Input.*`
 * commands on the surface's own session. Kept apart from viewer-input.ts, which serves tabs.
 * Coordinates are surface CSS px.
 */
import { BrowserStreamInput as BrowserStreamInputSchema } from '@overdeck/contracts';
import { Option, Schema } from 'effect';

type BrowserStreamInput = typeof BrowserStreamInputSchema.Type;

export type SurfaceInput = Extract<BrowserStreamInput, { readonly type: 'mouse' | 'wheel' | 'key' | 'text' }>;

/** Inbound socket messages: input, a side-panel resize, or close. */
export type SurfaceMessage =
  | { readonly kind: 'input'; readonly input: SurfaceInput }
  | { readonly kind: 'resize'; readonly width: number; readonly height: number }
  | { readonly kind: 'close' }
  | { readonly kind: 'ack' };

const decodeStreamInput = Schema.decodeUnknownOption(BrowserStreamInputSchema);

/** Parses one text message from the surface socket; null drops it. */
export function parseSurfaceMessage(text: string): SurfaceMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const record = value as { readonly type?: unknown; readonly width?: unknown; readonly height?: unknown } | null;
  if (record?.type === 'close') return { kind: 'close' };
  if (record?.type === 'ack') return { kind: 'ack' };
  if (record?.type === 'resize') {
    const { width, height } = record;
    return typeof width === 'number' && typeof height === 'number' && Number.isFinite(width) && Number.isFinite(height)
      ? { kind: 'resize', width, height }
      : null;
  }
  const decoded = Option.getOrNull(decodeStreamInput(value));
  if (decoded === null) return null;
  return decoded.type === 'mouse' || decoded.type === 'wheel' || decoded.type === 'key' || decoded.type === 'text'
    ? { kind: 'input', input: decoded }
    : null;
}

const MOUSE_TYPES = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' } as const;

/** The CDP command that applies one input. */
export function surfaceInputCommand(input: SurfaceInput): { readonly method: string; readonly params: Record<string, unknown> } {
  switch (input.type) {
    case 'mouse':
      return {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: MOUSE_TYPES[input.action],
          x: input.x,
          y: input.y,
          button: input.button,
          buttons: input.buttons,
          clickCount: input.clickCount,
          modifiers: input.modifiers,
        },
      };
    case 'wheel':
      return {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseWheel', x: input.x, y: input.y, deltaX: input.deltaX, deltaY: input.deltaY, modifiers: input.modifiers },
      };
    case 'key':
      return {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: input.action === 'up' ? 'keyUp' : input.text ? 'keyDown' : 'rawKeyDown',
          key: input.key,
          code: input.code,
          modifiers: input.modifiers,
          ...(input.keyCode !== undefined ? { windowsVirtualKeyCode: input.keyCode } : {}),
          ...(input.text !== undefined && input.action === 'down' ? { text: input.text } : {}),
        },
      };
    case 'text':
      return { method: 'Input.insertText', params: { text: input.text } };
  }
}

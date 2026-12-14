/**
 * Input event translation adapted from Chromium DevTools Frontend `InputModel.ts`
 * (https://chromium.googlesource.com/devtools/devtools-frontend, BSD-3-Clause License).
 *
 * Maps normalized pointer, wheel, keyboard, and allowlisted editing commands onto
 * Chrome DevTools Protocol `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` payloads.
 */

export type MouseButtonName = 'left' | 'middle' | 'right';

export interface KeyDescriptor {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly text?: string;
}

export const ALLOWED_EDITING_COMMANDS = [
  'selectAll',
  'undo',
  'redo',
  'deleteBackward',
  'deleteForward',
  'deleteWordBackward',
  'deleteWordForward',
  'moveBackward',
  'moveForward',
  'moveToBeginningOfLine',
  'moveToEndOfLine',
  'moveToBeginningOfDocument',
  'moveToEndOfDocument',
  'insertNewline',
  'insertTab',
] as const;

export type AllowedEditingCommand = (typeof ALLOWED_EDITING_COMMANDS)[number];

const EDITING_COMMAND_SET: ReadonlySet<string> = new Set<string>(ALLOWED_EDITING_COMMANDS);

/** Bitmask matching CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` `modifiers`. */
export const CDP_MODIFIER_ALT = 1;
export const CDP_MODIFIER_CTRL = 2;
export const CDP_MODIFIER_META = 4;
export const CDP_MODIFIER_SHIFT = 8;
export const CDP_MODIFIER_MASK_ALL = CDP_MODIFIER_ALT | CDP_MODIFIER_CTRL | CDP_MODIFIER_META | CDP_MODIFIER_SHIFT;

export const BUTTON_MASKS: Readonly<Record<MouseButtonName, number>> = {
  left: 1,
  right: 2,
  middle: 4,
};

export const KEY_DESCRIPTORS: Readonly<Record<string, KeyDescriptor>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, KeyDescriptor>, {
    Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
    Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
    Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
    ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
    Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
    End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
    Shift: { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 },
    Control: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
    Alt: { key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 },
    Meta: { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91 },
  }),
);

export function isAllowedEditingCommand(value: unknown): value is AllowedEditingCommand {
  return typeof value === 'string' && EDITING_COMMAND_SET.has(value);
}

export function normalizeModifierMask(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return 0;
  return raw & CDP_MODIFIER_MASK_ALL;
}

export function computeButtonMask(held: ReadonlySet<MouseButtonName>): number {
  let mask = 0;
  for (const button of held) mask |= BUTTON_MASKS[button];
  return mask;
}

export function primaryHeldButton(held: ReadonlySet<MouseButtonName>): MouseButtonName | 'none' {
  if (held.has('left')) return 'left';
  if (held.has('right')) return 'right';
  if (held.has('middle')) return 'middle';
  return 'none';
}

/** Resolves a named key or single printable ASCII character to a CDP key descriptor. */
export function resolveKeyDescriptor(rawKey: unknown): KeyDescriptor | undefined {
  if (typeof rawKey !== 'string' || rawKey.length === 0) return undefined;
  const known = Object.hasOwn(KEY_DESCRIPTORS, rawKey) ? KEY_DESCRIPTORS[rawKey] : undefined;
  if (known) return known;
  if (rawKey.length === 1) {
    const codePoint = rawKey.codePointAt(0) ?? 0;
    if (codePoint >= 0x21 && codePoint <= 0x7e) {
      const upper = rawKey.toUpperCase();
      const vk =
        (upper >= 'A' && upper <= 'Z') || (upper >= '0' && upper <= '9') ? (upper.codePointAt(0) ?? 0) : codePoint;
      const domCode =
        upper >= 'A' && upper <= 'Z' ? `Key${upper}` : upper >= '0' && upper <= '9' ? `Digit${upper}` : '';
      return { key: rawKey, code: domCode, windowsVirtualKeyCode: vk, text: rawKey };
    }
  }
  return undefined;
}

export interface CdpMouseEventParams {
  readonly type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
  readonly x: number;
  readonly y: number;
  readonly button?: MouseButtonName | 'none';
  readonly buttons?: number;
  readonly clickCount?: number;
  readonly modifiers?: number;
  readonly deltaX?: number;
  readonly deltaY?: number;
}

export function buildMouseMoveParams(input: {
  readonly x: number;
  readonly y: number;
  readonly button: MouseButtonName | 'none';
  readonly buttons: number;
  readonly modifiers?: number;
}): CdpMouseEventParams {
  return {
    type: 'mouseMoved',
    x: input.x,
    y: input.y,
    ...(input.button !== 'none' ? { button: input.button } : {}),
    buttons: input.buttons,
    ...(input.modifiers ? { modifiers: input.modifiers & CDP_MODIFIER_MASK_ALL } : {}),
  };
}

export function buildMouseButtonParams(input: {
  readonly type: 'mousePressed' | 'mouseReleased';
  readonly x: number;
  readonly y: number;
  readonly button: MouseButtonName;
  readonly buttons: number;
  readonly clickCount: 1 | 2 | 3;
  readonly modifiers?: number;
}): CdpMouseEventParams {
  return {
    type: input.type,
    x: input.x,
    y: input.y,
    button: input.button,
    buttons: input.buttons,
    clickCount: input.clickCount,
    ...(input.modifiers ? { modifiers: input.modifiers & CDP_MODIFIER_MASK_ALL } : {}),
  };
}

export function buildWheelParams(input: {
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly modifiers?: number;
}): CdpMouseEventParams {
  return {
    type: 'mouseWheel',
    x: input.x,
    y: input.y,
    deltaX: input.deltaX,
    deltaY: input.deltaY,
    ...(input.modifiers ? { modifiers: input.modifiers & CDP_MODIFIER_MASK_ALL } : {}),
  };
}

export interface CdpKeyEventParams {
  readonly type: 'rawKeyDown' | 'keyDown' | 'char' | 'keyUp';
  readonly key?: string;
  readonly code?: string;
  readonly windowsVirtualKeyCode?: number;
  readonly nativeVirtualKeyCode?: number;
  readonly text?: string;
  readonly unmodifiedText?: string;
  readonly modifiers?: number;
  readonly commands?: string[];
}

export function buildKeyEventParams(
  type: 'rawKeyDown' | 'char' | 'keyUp',
  descriptor: KeyDescriptor,
  modifiers: number,
): CdpKeyEventParams {
  const masked = modifiers & CDP_MODIFIER_MASK_ALL;
  return {
    type,
    ...(type === 'char' && descriptor.text !== undefined
      ? { text: descriptor.text, unmodifiedText: descriptor.text }
      : {}),
    key: descriptor.key,
    ...(descriptor.code ? { code: descriptor.code } : {}),
    windowsVirtualKeyCode: descriptor.windowsVirtualKeyCode,
    nativeVirtualKeyCode: descriptor.windowsVirtualKeyCode,
    modifiers: masked,
  };
}

/** Builds a CDP `keyDown` editing-command event (no host clipboard access). */
export function buildEditingCommandParams(command: AllowedEditingCommand): CdpKeyEventParams {
  return {
    type: 'keyDown',
    commands: [command],
  };
}

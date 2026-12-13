/**
 * ModalState tracking and racing pattern adapted from Microsoft Playwright MCP
 * (https://github.com/microsoft/playwright-mcp, Apache-2.0 License).
 *
 * Captures JavaScript dialogs (alert/confirm/prompt/beforeunload) and native filechoosers
 * deterministically so neither agent actions nor human takeover sessions hang waiting on
 * modal UI. Never auto-accepts confirm() dialogs.
 */
import { randomUUID } from 'node:crypto';
import type { Dialog, FileChooser, Page } from 'playwright-core';

export type ModalStateEntry =
  | {
      readonly kind: 'dialog';
      readonly id: string;
      readonly dialog: Dialog;
      readonly dialogType: string;
      readonly message: string;
      readonly defaultValue: string;
      readonly openedAt: string;
    }
  | {
      readonly kind: 'filechooser';
      readonly id: string;
      readonly chooser: FileChooser;
      readonly isMultiple: boolean;
      readonly openedAt: string;
    };

export type PublicModalState =
  | {
      readonly kind: 'dialog';
      readonly id: string;
      readonly dialogType: string;
      readonly message: string;
      readonly defaultValue: string;
      readonly openedAt: string;
    }
  | {
      readonly kind: 'filechooser';
      readonly id: string;
      readonly isMultiple: boolean;
      readonly openedAt: string;
    };

export function toPublicModalState(entry: ModalStateEntry): PublicModalState {
  if (entry.kind === 'dialog') {
    return {
      kind: 'dialog',
      id: entry.id,
      dialogType: entry.dialogType,
      message: entry.message,
      defaultValue: entry.defaultValue,
      openedAt: entry.openedAt,
    };
  }
  return {
    kind: 'filechooser',
    id: entry.id,
    isMultiple: entry.isMultiple,
    openedAt: entry.openedAt,
  };
}

type ModalWaiter = (modal: ModalStateEntry) => void;
type ModalChangeListener = (modals: readonly PublicModalState[]) => void;

export interface ModalControllerOptions {
  /**
   * When true, non-confirm dialogs are dismissed automatically if no human takeover is attached.
   * confirm() dialogs are NEVER auto-accepted under any mode.
   */
  readonly autoDismissDialogs?: boolean;
}

export class PageModalController {
  private readonly modals: ModalStateEntry[] = [];
  private readonly waiters = new Set<ModalWaiter>();
  private readonly listeners = new Set<ModalChangeListener>();
  private autoDismissDialogs: boolean;
  private disposed = false;

  constructor(
    private readonly page: Page,
    options: ModalControllerOptions = {},
  ) {
    this.autoDismissDialogs = options.autoDismissDialogs === true;
    this.page.on('dialog', this.onDialog);
    this.page.on('filechooser', this.onFileChooser);
    this.page.once('close', this.onClose);
  }

  setAutoDismissDialogs(enabled: boolean): void {
    this.autoDismissDialogs = enabled;
  }

  pending(): readonly ModalStateEntry[] {
    return [...this.modals];
  }

  publicStates(): readonly PublicModalState[] {
    return this.modals.map(toPublicModalState);
  }

  onChange(listener: ModalChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyChange(): void {
    const snapshot = this.publicStates();
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  private pushModal(entry: ModalStateEntry): void {
    this.modals.push(entry);
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      waiter(entry);
    }
    this.notifyChange();
  }

  private readonly onDialog = (dialog: Dialog): void => {
    if (this.disposed) {
      void dialog.dismiss().catch(() => undefined);
      return;
    }
    if (this.autoDismissDialogs) {
      void dialog.dismiss().catch(() => undefined);
      return;
    }
    this.pushModal({
      kind: 'dialog',
      id: `dlg-${randomUUID()}`,
      dialog,
      dialogType: dialog.type(),
      message: dialog.message(),
      defaultValue: dialog.defaultValue(),
      openedAt: new Date().toISOString(),
    });
  };

  private readonly onFileChooser = (chooser: FileChooser): void => {
    if (this.disposed) return;
    this.pushModal({
      kind: 'filechooser',
      id: `fc-${randomUUID()}`,
      chooser,
      isMultiple: chooser.isMultiple(),
      openedAt: new Date().toISOString(),
    });
  };

  private readonly onClose = (): void => {
    this.dispose();
  };

  /**
   * Races an action against modal opening (Playwright MCP `_raceAgainstModalStates`).
   * If a modal is already pending or opens mid-action, returns `{ interruptedByModal }` immediately.
   */
  async raceAgainstModalStates<T>(
    action: () => Promise<T>,
  ): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly modal: ModalStateEntry }> {
    const existing = this.modals[0];
    if (existing) return { ok: false, modal: existing };

    let resolveModal!: ModalWaiter;
    const modalOpened = new Promise<{ readonly ok: false; readonly modal: ModalStateEntry }>((resolve) => {
      resolveModal = (modal) => resolve({ ok: false, modal });
      this.waiters.add(resolveModal);
    });

    try {
      return await Promise.race([
        action().then((value): { readonly ok: true; readonly value: T } => ({ ok: true, value })),
        modalOpened,
      ]);
    } finally {
      this.waiters.delete(resolveModal);
    }
  }

  async resolveDialog(
    id: string,
    action: { readonly accept: boolean; readonly promptText?: string },
  ): Promise<boolean> {
    const index = this.modals.findIndex((entry) => entry.kind === 'dialog' && entry.id === id);
    if (index === -1) return false;
    const [entry] = this.modals.splice(index, 1);
    this.notifyChange();
    if (!entry || entry.kind !== 'dialog') return false;
    if (action.accept) {
      await entry.dialog.accept(action.promptText);
    } else {
      await entry.dialog.dismiss();
    }
    return true;
  }

  async resolveFileChooser(id: string, files: readonly string[]): Promise<boolean> {
    const index = this.modals.findIndex((entry) => entry.kind === 'filechooser' && entry.id === id);
    if (index === -1) return false;
    const [entry] = this.modals.splice(index, 1);
    this.notifyChange();
    if (!entry || entry.kind !== 'filechooser') return false;
    await entry.chooser.setFiles([...files]);
    return true;
  }

  /** Clears pending modals cleanly on epoch rotation or handback (dismisses dialogs, sets empty file lists). */
  async clearAll(): Promise<void> {
    const pending = this.modals.splice(0);
    if (pending.length > 0) this.notifyChange();
    for (const entry of pending) {
      if (entry.kind === 'dialog') {
        await entry.dialog.dismiss().catch(() => undefined);
      } else {
        await entry.chooser.setFiles([]).catch(() => undefined);
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.page.off('dialog', this.onDialog);
    this.page.off('filechooser', this.onFileChooser);
    this.page.off('close', this.onClose);
    this.waiters.clear();
    void this.clearAll();
  }
}

const controllers = new WeakMap<Page, PageModalController>();

export function attachModalController(page: Page, options?: ModalControllerOptions): PageModalController {
  let controller = controllers.get(page);
  if (!controller) {
    controller = new PageModalController(page, options);
    controllers.set(page, controller);
  } else if (options?.autoDismissDialogs !== undefined) {
    controller.setAutoDismissDialogs(options.autoDismissDialogs);
  }
  return controller;
}

export function getModalController(page: Page): PageModalController | undefined {
  return controllers.get(page);
}

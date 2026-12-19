/**
 * ModalState tracking and racing pattern adapted from Microsoft Playwright MCP
 * (https://github.com/microsoft/playwright-mcp, Apache-2.0 License).
 *
 * Captures JavaScript dialogs (alert/confirm/prompt/beforeunload) and native filechoosers
 * deterministically so neither agent actions nor human takeover sessions hang waiting on
 * modal UI. Only an explicit answer accepts a confirm() dialog.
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

/** Whether to accept a dialog the page just opened. */
export type DialogAnswer = (dialog: { readonly type: string; readonly message: string }) => boolean;

type ModalWaiter = (modal: ModalStateEntry) => void;
type ModalChangeListener = (modals: readonly PublicModalState[]) => void;

export interface ModalControllerOptions {
  /**
   * When true, dialogs are dismissed automatically because no person is there to answer them.
   */
  readonly autoDismissDialogs?: boolean;
}

function isModalGoneError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /target closed|page closed|context closed|browser has been closed|already handled|no dialog is showing|cannot find|not found|detached/iu.test(
    error.message,
  );
}

export class PageModalController {
  private readonly modals: ModalStateEntry[] = [];
  private readonly inFlight = new Set<string>();
  private readonly waiters = new Set<ModalWaiter>();
  private readonly listeners = new Set<ModalChangeListener>();
  private autoDismissDialogs: boolean;
  private answer: DialogAnswer | undefined;
  private disposed = false;
  private generation = 0;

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
    // A person has taken the page, so its questions are theirs.
    if (!enabled) this.answer = undefined;
  }

  /**
   * Lets the host answer every dialog, one already open included, until released. An unanswered
   * dialog freezes the whole page, so nothing the host does there may leave one waiting.
   */
  async answerDialogs(answer: DialogAnswer): Promise<() => void> {
    this.answer = answer;
    this.autoDismissDialogs = true;
    for (const entry of this.pending()) {
      if (entry.kind !== 'dialog' || !this.removeModalById(entry.id)) continue;
      this.notifyChange();
      await this.reply(entry.dialog, answer);
    }
    return () => {
      if (this.answer === answer) this.answer = undefined;
    };
  }

  private async reply(dialog: Dialog, answer: DialogAnswer): Promise<void> {
    const accept = answer({ type: dialog.type(), message: dialog.message() });
    await (accept ? dialog.accept() : dialog.dismiss()).catch(() => undefined);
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
    if (this.answer) {
      void this.reply(dialog, this.answer);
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

  private removeModalById(id: string): boolean {
    const index = this.modals.findIndex((entry) => entry.id === id);
    if (index === -1) return false;
    this.modals.splice(index, 1);
    return true;
  }

  async resolveDialog(
    id: string,
    action: { readonly accept: boolean; readonly promptText?: string },
  ): Promise<boolean> {
    if (this.disposed || this.inFlight.has(id)) return false;
    const entry = this.modals.find((item) => item.kind === 'dialog' && item.id === id);
    if (!entry || entry.kind !== 'dialog') return false;
    const epoch = this.generation;
    this.inFlight.add(id);
    try {
      if (action.accept) {
        await entry.dialog.accept(action.promptText);
      } else {
        await entry.dialog.dismiss();
      }
      if (this.generation === epoch && this.removeModalById(id)) {
        this.notifyChange();
      }
      return true;
    } catch (error) {
      const stale =
        this.disposed ||
        this.generation !== epoch ||
        (typeof this.page.isClosed === 'function' && this.page.isClosed()) ||
        isModalGoneError(error);
      if (stale) {
        if (this.removeModalById(id)) this.notifyChange();
      } else {
        this.notifyChange();
      }
      throw error;
    } finally {
      this.inFlight.delete(id);
    }
  }

  async resolveFileChooser(id: string, files: readonly string[]): Promise<boolean> {
    if (this.disposed || this.inFlight.has(id)) return false;
    const entry = this.modals.find((item) => item.kind === 'filechooser' && item.id === id);
    if (!entry || entry.kind !== 'filechooser') return false;
    const epoch = this.generation;
    this.inFlight.add(id);
    try {
      await entry.chooser.setFiles([...files]);
      if (this.generation === epoch && this.removeModalById(id)) {
        this.notifyChange();
      }
      return true;
    } catch (error) {
      const stale =
        this.disposed ||
        this.generation !== epoch ||
        (typeof this.page.isClosed === 'function' && this.page.isClosed()) ||
        isModalGoneError(error);
      if (stale) {
        if (this.removeModalById(id)) this.notifyChange();
      } else {
        this.notifyChange();
      }
      throw error;
    } finally {
      this.inFlight.delete(id);
    }
  }

  /** Clears pending modals cleanly on epoch rotation or handback (dismisses dialogs, sets empty file lists). */
  async clearAll(): Promise<void> {
    this.generation += 1;
    const pending = this.modals.splice(0);
    if (pending.length > 0) this.notifyChange();
    for (const entry of pending) {
      if (this.inFlight.has(entry.id)) continue;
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
    this.generation += 1;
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

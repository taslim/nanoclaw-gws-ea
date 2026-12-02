import { getGwsEaProfile } from '../../gws-ea-profile/db.js';
import { pageAttention, principalPages, type PrincipalPageMount, type WebMountPath } from '../mounts.js';
import { renderAppIcon, type AppMark } from './app-logos.js';
import { pageScript } from './client.js';
import { escapeHtml, icon, type IconName } from './html.js';
import { KIT_STYLE } from './style.js';

export interface ShellPage {
  readonly title: string;
  readonly path: WebMountPath;
  readonly icon?: IconName;
  /** How many things on the page need the principal; the navigation shows a count when there are any. */
  readonly attention?: number;
}
export interface Shell {
  readonly assistantName: string;
  /** Home first, then every other principal page in registration order. */
  readonly pages: readonly ShellPage[];
}

/** The navigation's counts are a nicety, so a slow page delays every other page less than Home waits for it. */
const NAVIGATION_ATTENTION_WAIT_MS = 1000;

/**
 * Read per request, so a renamed assistant, a newly registered page or a new count shows on the next load.
 * A caller that has already read each page's attention passes the counts so they are not read twice.
 */
export async function readShell(
  pages: readonly PrincipalPageMount[] = principalPages(),
  attention?: ReadonlyMap<WebMountPath, number>,
): Promise<Shell> {
  const ordered = [...pages].sort((left, right) => Number(right.path === '/') - Number(left.path === '/'));
  const [profile, counts] = await Promise.all([
    getGwsEaProfile(),
    attention
      ? ordered.map(({ path }) => attention.get(path) ?? 0)
      : Promise.all(ordered.map(async (page) => (await pageAttention(page, NAVIGATION_ATTENTION_WAIT_MS)).length)),
  ]);
  return {
    assistantName: profile.assistant_display_name ?? 'Your assistant',
    pages: ordered.map(({ title, path, icon: pageIcon }, index) => ({
      title,
      path,
      ...(pageIcon ? { icon: pageIcon } : {}),
      ...(counts[index] ? { attention: counts[index] } : {}),
    })),
  };
}

export interface PrincipalPage {
  readonly shell: Shell;
  /** The registered page this document belongs to, marked as current in the navigation and the phone's tab bar. */
  readonly page: WebMountPath;
  /** This view's title; the document title adds the page's. */
  readonly title: string;
  readonly view: string;
  readonly narrow?: boolean;
  readonly outcome: string;
  readonly error: boolean;
  /** Trusted markup: every value in it must already be escaped. */
  readonly content: string;
  readonly noscript?: string;
  readonly style?: string;
  /** Runs inside the kit's script scope; see `pageScript`. */
  readonly script?: string;
}

type AttributeValue = string | number | true;
/** Escaped attributes; `true` writes a bare attribute. */
export type Attributes = Readonly<Record<string, AttributeValue | undefined | false>>;

function attributes(values: Attributes = {}): string {
  return Object.entries(values)
    .flatMap(([name, value]) =>
      value === undefined || value === false
        ? []
        : [value === true ? ` ${name}` : ` ${name}="${escapeHtml(String(value))}"`],
    )
    .join('');
}

function needsYou(count: number): string {
  return count === 1 ? '1 needs you' : `${count} need you`;
}

function navigation(shell: Shell, current: WebMountPath): string {
  return `<nav class="shell-nav" aria-label="Pages"><ul>${shell.pages
    .map(({ title, path, icon: pageIcon, attention }) => {
      const count = attention
        ? `<span class="nav-count"><span aria-hidden="true">${attention}</span><span class="sr-only">, ${needsYou(attention)}</span></span>`
        : '';
      return `<li><a href="${escapeHtml(path)}" data-navigation${path === current ? ' aria-current="page"' : ''}>${icon(pageIcon ?? 'apps', 'tab-icon')}<span>${escapeHtml(title)}</span>${count}</a></li>`;
    })
    .join('')}</ul></nav>`;
}

/**
 * A menu button and the menu it opens. Items are `role="menuitem"` controls with `tabindex="-1"`, which the
 * kit's script moves focus between. On a phone the menu is a sheet: it names what it acts on and ends with
 * Cancel, both of which a desktop dropdown leaves out.
 */
export function renderMenu(id: string, label: string, items: readonly string[], subject = ''): string {
  const sheetTop = `<div class="sheet-grab" data-sheet-grab aria-hidden="true">${subject ? `<p class="sheet-title">${escapeHtml(subject)}</p>` : ''}</div>`;
  const cancel =
    '<button class="sheet-cancel" type="button" role="menuitem" tabindex="-1" data-menu-close>Cancel</button>';
  return `<div class="menu"><button class="button icon-button" type="button" data-menu-button aria-haspopup="menu" aria-expanded="false" aria-controls="${escapeHtml(id)}" aria-label="${escapeHtml(label)}">${icon('more')}</button><div role="menu" id="${escapeHtml(id)}" aria-label="${escapeHtml(label)}" hidden>${sheetTop}${items.join('')}${cancel}</div></div>`;
}

export type BadgeTone = 'neutral' | 'success' | 'warning' | 'accent';

/**
 * The status pill: it names a status in words and the tone only repeats it. Only a state that needs the
 * principal gets one. A label that is not a status has no dot.
 */
export function renderBadge(label: string, tone: BadgeTone = 'neutral', status = true): string {
  const classes = ['badge', ...(tone === 'neutral' ? [] : [`badge-${tone}`]), ...(status ? [] : ['badge-plain'])];
  return `<span class="${classes.join(' ')}">${escapeHtml(label)}</span>`;
}

/** Where the page's outcome message goes: under the title, so the title stays the first thing read. */
const OUTCOME_SLOT = '<!--outcome-->';

export interface PageHeader {
  readonly title: string;
  /** Home's title: the assistant's name, set larger than any page's. */
  readonly display?: boolean;
  /** Leads the title on an app's own pages. */
  readonly app?: AppMark;
  readonly status?: { readonly label: string; readonly tone: BadgeTone };
  /** Trusted markup for small facts beside the status. */
  readonly meta?: string;
  /** Trusted markup: buttons, a menu or forms, each placed at the end of the title row. */
  readonly actions?: string;
}

export function renderPageHeader(header: PageHeader): string {
  const lead = header.app ? renderAppIcon({ ...header.app, size: 64 }) : '';
  const facts = `${header.status ? renderBadge(header.status.label, header.status.tone) : ''}${header.meta ?? ''}`;
  return `<div class="page-heading"><div class="page-title">${lead}<div class="page-title-text"><h1${header.display ? ' class="display"' : ''}>${escapeHtml(header.title)}</h1>${facts ? `<div class="page-metadata">${facts}</div>` : ''}</div></div>${header.actions ?? ''}</div>${OUTCOME_SLOT}`;
}

/** `metadata` and `action` are trusted markup. */
export function renderPageHeading(title: string, metadata = '', action = ''): string {
  return renderPageHeader({ title, meta: metadata, actions: action });
}

/** Named for where it goes, so it reads the same wherever it appears. */
export function renderBackLink(href: string, label: string): string {
  return `<a class="back-link" href="${escapeHtml(href)}" data-navigation>${icon('chevron-back')}<span>${escapeHtml(label)}</span></a>`;
}

/** What goes here and the one action that starts it; no explanation. `action` is trusted markup. */
export function renderEmptyState(title: string, iconName: IconName, action = '', extraClass = '', id = ''): string {
  return `<section class="empty-state${extraClass ? ` ${extraClass}` : ''}"${id ? ` id="${escapeHtml(id)}" hidden` : ''}><span class="empty-icon">${icon(iconName)}</span><h2>${escapeHtml(title)}</h2>${action}</section>`;
}

/** Copies the text of the element with `sourceId`; the result is announced as well as shown. */
export function renderCopyButton(sourceId: string, label: string): string {
  return `<button class="button button-secondary button-row" type="button" data-copy-from="${escapeHtml(sourceId)}" aria-label="${escapeHtml(label)}"><span data-copy-label>Copy</span></button>`;
}

/** The copy button as an icon, for a value in a row; a check stands in for the word while it is copied. */
export function renderCopyIconButton(sourceId: string, label: string, attributesHtml = ''): string {
  return `<button class="button icon-button copy-icon" type="button" data-copy-from="${escapeHtml(sourceId)}" aria-label="${escapeHtml(label)}"${attributesHtml}>${icon('copy', 'copy-idle')}${icon('check', 'copy-done')}</button>`;
}

export function renderSwitch(options: {
  readonly checked: boolean;
  readonly label: string;
  readonly stateText: string;
  readonly name?: string;
}): string {
  const dataName = options.name ? ` data-switch-name="${escapeHtml(options.name)}"` : '';
  return `<button class="switch" type="submit" role="switch" aria-checked="${options.checked ? 'true' : 'false'}" aria-label="${escapeHtml(options.label)}"${dataName}><span class="switch-state">${escapeHtml(options.stateText)}</span><span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span></button>`;
}

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger';
/** `row` sits inside a row; `large` is a phone's main action. */
export type ButtonSize = 'row' | 'default' | 'large';

interface ButtonBase {
  readonly label: string;
  readonly variant: ButtonVariant;
  readonly size?: ButtonSize;
  readonly icon?: IconName;
  /** Names the button for assistive technology when its label alone would be ambiguous, as in a list of rows. */
  readonly ariaLabel?: string;
  readonly attributes?: Attributes;
}
export type ButtonSpec =
  | (ButtonBase & { readonly href: string })
  | (ButtonBase & {
      readonly href?: undefined;
      readonly type?: 'submit' | 'button';
      /** Shown while the form it submits is being sent, in the same space as the label. */
      readonly pendingLabel?: string;
    });

function buttonClasses(spec: ButtonBase): string {
  const size = spec.size ?? 'default';
  return ['button', `button-${spec.variant}`, ...(size === 'default' ? [] : [`button-${size}`])].join(' ');
}

/**
 * A button, or a link drawn as one when it navigates. A submit button with a pending label holds both labels
 * in one cell; the kit's script swaps which is visible while the form is sent.
 */
export function renderButton(spec: ButtonSpec): string {
  const lead = spec.icon ? icon(spec.icon) : '';
  const common = { class: buttonClasses(spec), 'aria-label': spec.ariaLabel, ...spec.attributes };
  if (spec.href !== undefined)
    return `<a${attributes({ ...common, href: spec.href, 'data-navigation': true })}>${lead}<span>${escapeHtml(spec.label)}</span></a>`;
  const type = spec.type ?? 'submit';
  const label = spec.pendingLabel
    ? `<span class="button-text"><span data-button-label>${escapeHtml(spec.label)}</span><span data-button-pending>${escapeHtml(spec.pendingLabel)}</span></span>`
    : `<span>${escapeHtml(spec.label)}</span>`;
  return `<button${attributes({ ...common, type, 'data-pending-label': spec.pendingLabel })}>${lead}${label}</button>`;
}

export interface SegmentedOption {
  readonly value: string;
  readonly label: string;
}

/**
 * A choice between two options that takes effect when chosen. Each option is a submit button named `name`
 * with its own value, so the form around it posts the chosen value; choosing the option already chosen sends
 * nothing. Arrow keys move between the options and choose, as in any radio group.
 */
export function renderSegmented(spec: {
  /** Names the choice, such as which action it governs. */
  readonly label: string;
  readonly name: string;
  readonly options: readonly [SegmentedOption, SegmentedOption];
  /** No option is drawn as chosen while the value is unknown or matches none. */
  readonly value: string | undefined;
  readonly attributes?: Attributes;
}): string {
  const matched = spec.options.some((option) => option.value === spec.value);
  const options = spec.options
    .map((option, index) => {
      const checked = option.value === spec.value;
      // The group keeps one tab stop: the chosen option, or the first while none is chosen.
      const focusable = checked || (!matched && index === 0);
      return `<button class="segmented-option" type="submit" role="radio" name="${escapeHtml(spec.name)}" value="${escapeHtml(option.value)}" aria-checked="${checked}" tabindex="${focusable ? 0 : -1}">${escapeHtml(option.label)}</button>`;
    })
    .join('');
  return `<div${attributes({ class: 'segmented', role: 'radiogroup', 'aria-label': spec.label, 'data-segmented': true, ...spec.attributes })}>${options}</div>`;
}

/** `body` and `actions` are trusted markup. */
export function renderSection(section: {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly actions?: string;
}): string {
  const title = `<h2 class="section-title" id="${escapeHtml(section.id)}">${escapeHtml(section.title)}</h2>`;
  const head = section.actions ? `<div class="section-head">${title}${section.actions}</div>` : title;
  return `<section class="section" aria-labelledby="${escapeHtml(section.id)}">${head}${section.body}</section>`;
}

export interface RowSpec {
  readonly title: string;
  /** One line under the title. */
  readonly sub?: string;
  /** Trusted markup that leads the row: an app icon or an icon tile. */
  readonly lead?: string;
  /** Trusted markup at the end of the row: a button, a status pill, a segmented choice or a menu. */
  readonly trailing?: string;
  /** The whole row opens this page; without `trailing` it ends with a chevron. */
  readonly href?: string;
  readonly attributes?: Attributes;
}

/** One item of a stack. */
export function renderRow(row: RowSpec): string {
  const lead = row.lead ? `<span class="row-lead">${row.lead}</span>` : '';
  const main = `<span class="row-main"><span class="row-title">${escapeHtml(row.title)}</span>${row.sub ? `<span class="row-sub">${escapeHtml(row.sub)}</span>` : ''}</span>`;
  if (row.href === undefined)
    return `<li${attributes({ class: 'row', ...row.attributes })}>${lead}${main}${row.trailing ?? ''}</li>`;
  const link = attributes({ href: row.href, 'data-navigation': true });
  if (row.trailing)
    return `<li${attributes({ class: 'row', ...row.attributes })}><a class="row-link"${link}>${lead}${main}</a>${row.trailing}</li>`;
  return `<li${attributes(row.attributes)}><a class="row"${link}>${lead}${main}${icon('arrow', 'row-chevron')}</a></li>`;
}

/** Rows on one soft surface. `rows` are `renderRow` results or other trusted `<li>` markup. */
export function renderStack(rows: readonly string[], label?: string): string {
  return `<ul${attributes({ class: 'stack', 'aria-label': label })}>${rows.join('')}</ul>`;
}

/** Decorative: whatever it marks is named beside it. */
export function renderIconTile(name: IconName): string {
  return `<span class="icon-tile" aria-hidden="true">${icon(name)}</span>`;
}

/** `body` is trusted markup. A lifted card is for what needs the principal. */
export function renderCard(
  body: string,
  options: { readonly lifted?: boolean; readonly attributes?: Attributes } = {},
): string {
  return `<div${attributes({ ...options.attributes, class: `card${options.lifted ? ' card-lifted' : ''}` })}>${body}</div>`;
}

export interface KeyValue {
  readonly label: string;
  readonly value: string;
  /** Trusted markup shown instead of `value`. */
  readonly valueHtml?: string;
  /** Codes, identifiers and raw values. */
  readonly mono?: boolean;
  /** Lets a copy button or a script find the value. */
  readonly id?: string;
  /** Trusted markup at the end of the pair, such as a copy button. */
  readonly action?: string;
}

export function renderKeyValues(pairs: readonly KeyValue[], label?: string): string {
  return `<dl${attributes({ class: 'kv', 'aria-label': label })}>${pairs
    .map(
      (pair) =>
        `<div class="kv-row"><dt>${escapeHtml(pair.label)}</dt><dd${attributes({ class: pair.mono ? 'mono' : undefined, id: pair.id })}>${pair.valueHtml ?? escapeHtml(pair.value)}</dd>${pair.action ? `<div class="kv-action">${pair.action}</div>` : ''}</div>`,
    )
    .join('')}</dl>`;
}

/** `body` is trusted markup, shown only once the principal opens it. */
export function renderDisclosure(summary: string, body: string, open = false): string {
  return `<details class="disclosure"${open ? ' open' : ''}><summary>${escapeHtml(summary)}${icon('chevron-down')}</summary><div class="disclosure-body">${body}</div></details>`;
}

/**
 * A labelled control with a line kept for its message, so the form never moves when one appears. `control` is
 * trusted markup whose element has `id`; give it `aria-describedby="<id>-error"` and, with an error,
 * `aria-invalid="true"`.
 */
export function renderField(field: {
  readonly id: string;
  readonly label: string;
  readonly control: string;
  readonly optional?: boolean;
  readonly error?: string;
}): string {
  const optional = field.optional ? ' <span class="optional" aria-hidden="true">Optional</span>' : '';
  return `<div class="field"><label for="${escapeHtml(field.id)}">${escapeHtml(field.label)}${optional}</label>${field.control}<p class="field-error" id="${escapeHtml(field.id)}-error">${escapeHtml(field.error ?? '')}</p></div>`;
}

/** The view's own actions, primary first. On a phone they stay within reach above the tab bar. */
export function renderActionBar(actions: string): string {
  return `<div class="action-bar">${actions}</div>`;
}

export function renderPrincipalPage(spec: PrincipalPage, nonce: string): string {
  const { shell } = spec;
  const pageTitle = shell.pages.find(({ path }) => path === spec.page)?.title;
  const title = [spec.title, ...(pageTitle && pageTitle !== spec.title ? [pageTitle] : []), shell.assistantName]
    .map(escapeHtml)
    .join(' · ');
  const attribute = escapeHtml(nonce);
  const outcome = `<p id="outcome" role="${spec.error ? 'alert' : 'status'}" tabindex="-1" data-error="${spec.error}"${spec.outcome ? '' : ' hidden'}>${escapeHtml(spec.outcome)}</p>`;
  // Escaped text cannot spell the slot, so only a heading's own slot is ever filled.
  const content = spec.content.includes(OUTCOME_SLOT)
    ? spec.content.replace(OUTCOME_SLOT, () => outcome)
    : `${outcome}${spec.content}`;
  const nameInner = `<span class="shell-mark" aria-hidden="true">${escapeHtml(initial(shell.assistantName))}</span><span>${escapeHtml(shell.assistantName)}</span>`;
  // Home's own title is the assistant's name, so the bar would only repeat it there.
  const name =
    spec.page === '/'
      ? ''
      : shell.pages.some(({ path }) => path === '/')
        ? `<a class="shell-name" href="/" data-navigation>${nameInner}</a>`
        : `<p class="shell-name">${nameInner}</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light dark"><meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#0a0a0a" media="(prefers-color-scheme: dark)"><title>${title}</title><style nonce="${attribute}">${KIT_STYLE}${spec.style ?? ''}</style></head><body><header class="shell">${name}${navigation(shell, spec.page)}</header><main tabindex="-1" data-view="${escapeHtml(spec.view)}"${spec.narrow ? ' data-width="narrow"' : ''}>${content}${spec.noscript ? `<noscript><p class="field-hint">${escapeHtml(spec.noscript)}</p></noscript>` : ''}</main><p id="announcer" class="sr-only" role="status" aria-live="polite"></p><dialog id="confirm-dialog" aria-labelledby="confirm-heading" aria-describedby="confirm-description"><div class="sheet-grab" data-sheet-grab aria-hidden="true"></div><h2 id="confirm-heading"></h2><p id="confirm-description"></p><div class="dialog-actions"><button class="button button-secondary" type="button" id="confirm-cancel" data-dialog-close>Cancel</button><button class="button button-danger" type="button" id="confirm-action"></button></div></dialog><script nonce="${attribute}">${pageScript(spec.script)}</script></body></html>`;
}

function initial(name: string): string {
  return ([...name.trim()][0] ?? '•').toLocaleUpperCase();
}

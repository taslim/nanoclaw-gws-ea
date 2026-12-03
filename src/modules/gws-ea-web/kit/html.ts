import { OUTLINE_PATHS, SOLID_PATHS } from './icons.js';

export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/gu,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character,
  );
}

export type IconName = keyof typeof OUTLINE_PATHS;
/** An icon a page can be marked with: its tab shows the solid form while the page is open. */
export type PageIconName = keyof typeof SOLID_PATHS;

export function icon(name: IconName, className = ''): string {
  return `<svg class="icon ${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${OUTLINE_PATHS[name]}</svg>`;
}

export function solidIcon(name: PageIconName, className = ''): string {
  return `<svg class="icon ${className}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${SOLID_PATHS[name]}</svg>`;
}

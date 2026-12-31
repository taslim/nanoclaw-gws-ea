import { getDb } from '../../db/connection.js';
import { listPeople } from '../gws-ea-people/db.js';
import { compilePrivateValue, givesAway, streamOf } from '../gws-ea-privacy/match.js';
import { checkOutbound } from '../gws-ea-privacy/outbound.js';
import { signalManualChange } from './changes.js';

export const MANUAL_KEYS = ['priorities', 'principles', 'style', 'preferences', 'authority', 'narrative'] as const;
export type ManualKey = (typeof MANUAL_KEYS)[number];
export const MANUAL_SECTION_BUDGET_CHARS = 600;
/**
 * Principles are read on every decision, so an over-long section still shows its start. No other section may:
 * authority without its last lines could grant more than the principal did.
 */
export const PRINCIPLES_BUDGET_CHARS = 1_500;
/** A limit, not a display budget: the agents that write to others have only this text, so none of it may drop off. */
export const HOUSE_STYLE_MAX_CHARS = 800;
export const MANUAL_LABELS: Readonly<Record<ManualKey, string>> = {
  priorities: 'Priorities',
  principles: 'Principles',
  style: 'House style',
  preferences: 'Preferences beyond scheduling',
  authority: 'Granted authority',
  narrative: 'Who the principal is',
};

export interface ManualSection {
  readonly key: ManualKey;
  readonly text: string;
  readonly updated_at: string;
}
interface ManualRow extends ManualSection {
  readonly previous_text: string | null;
  readonly previous_updated_at: string | null;
}

export function manualKey(value: unknown): ManualKey {
  const key = MANUAL_KEYS.find((candidate) => candidate === value);
  if (key === undefined) throw new Error(`Section must be one of: ${MANUAL_KEYS.join(', ')}`);
  return key;
}

export async function getManualSections(): Promise<ManualSection[]> {
  const rows = await getDb().all<ManualSection>('SELECT key, text, updated_at FROM gws_ea_manual_sections');
  return MANUAL_KEYS.flatMap((key) => rows.filter((row) => row.key === key));
}

export async function getManualSection(key: ManualKey): Promise<ManualSection | undefined> {
  return getDb().get<ManualSection>('SELECT key, text, updated_at FROM gws_ea_manual_sections WHERE key=?', key);
}

/** Only the retained previous value: current prose is read through `get`, never echoed as history. */
export async function getManualHistory(key?: ManualKey): Promise<ManualSection[]> {
  const rows = await getDb().all<ManualRow>('SELECT * FROM gws_ea_manual_sections');
  return MANUAL_KEYS.flatMap((candidate) =>
    rows.flatMap((row) =>
      row.key === candidate &&
      (key === undefined || row.key === key) &&
      row.previous_text !== null &&
      row.previous_updated_at !== null
        ? [{ key: row.key, text: row.previous_text, updated_at: row.previous_updated_at }]
        : [],
    ),
  );
}

export function manualSectionBudget(key: ManualKey): number {
  if (key === 'style') return HOUSE_STYLE_MAX_CHARS;
  return key === 'principles' ? PRINCIPLES_BUDGET_CHARS : MANUAL_SECTION_BUDGET_CHARS;
}

/** Size affects presentation alone, except for the house style. Empty text clears a section without inventing another delete interface. */
export async function setManualSection(
  key: ManualKey,
  text: string,
): Promise<{
  readonly section: ManualSection;
  readonly characters: number;
  readonly words: number;
  readonly front_page_budget_characters: number;
  readonly over_front_page_budget: boolean;
}> {
  manualKey(key);
  if (typeof text !== 'string') throw new Error('Manual text must be text');
  if (key === 'style') {
    if (text.length > HOUSE_STYLE_MAX_CHARS)
      throw new Error(
        `The house style holds up to ${HOUSE_STYLE_MAX_CHARS} characters, and this is ${text.length}: merge it into fewer, more general lines.`,
      );
    if (/\S@\S/u.test(text)) throw new Error('The house style holds an email address: keep it a general rule.');
    const outbound = await checkOutbound(text, 'others');
    if (!outbound.allowed) throw new Error(`The house style cannot be saved: ${outbound.reason}`);
    const reading = streamOf([text]);
    // A single name is often an ordinary word ("Will", "Mark"), so only a full name is certain.
    if (
      (await listPeople()).some(
        ({ name }) => /\S\s+\S/u.test(name) && givesAway(compilePrivateValue('other', name), reading),
      )
    )
      throw new Error(
        'The house style names someone the principal knows, and agents talking to other people read it: keep it a general rule, and save what is only about them with the person.',
      );
  }
  const section = await getDb().transaction(async () => {
    const previous = await getManualSection(key);
    // A repeated save, such as a retry after a timeout, keeps the real previous value.
    if (previous?.text === text) return previous;
    const saved: ManualSection = { key, text, updated_at: new Date().toISOString() };
    await getDb().run(
      `INSERT INTO gws_ea_manual_sections (key, text, updated_at, previous_text, previous_updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET text=excluded.text, updated_at=excluded.updated_at,
         previous_text=excluded.previous_text, previous_updated_at=excluded.previous_updated_at`,
      key,
      text,
      saved.updated_at,
      previous?.text ?? null,
      previous?.updated_at ?? null,
    );
    return saved;
  });
  await signalManualChange();
  return {
    section,
    characters: text.length,
    words: text.match(/\S+/gu)?.length ?? 0,
    front_page_budget_characters: manualSectionBudget(key),
    over_front_page_budget: text.length > manualSectionBudget(key),
  };
}

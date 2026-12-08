import { describe, expect, it } from 'vitest';

import { PAGE_VOCABULARY } from './control-facts.js';

describe('PAGE_VOCABULARY SPA and structured-field rules', () => {
  it('distinguishes inert javascript stubs from executable javascript URLs', () => {
    const inert = PAGE_VOCABULARY.inertJavascript;
    for (const value of [
      'javascript:void(0)',
      'javascript:void(0);',
      'javascript:;',
      'javascript:',
      'JAVASCRIPT: void ( 0 )',
    ])
      expect(inert.test(value), value).toBe(true);
    for (const value of ['javascript:alert(1)', 'javascript:fetch("/pay")', 'https://shop.example/'])
      expect(inert.test(value), value).toBe(false);
  });

  it('keeps prose and speaking field names on the deny-list before recognizing structured single-line fields', () => {
    const prose = PAGE_VOCABULARY.proseField;
    const structuredAc = PAGE_VOCABULARY.structuredAutocomplete;
    const structured = PAGE_VOCABULARY.structuredField;

    // Deny-list catches prose/chat fields even when paired with structured autocomplete or labels.
    for (const desc of [
      'given-name Write a message to host',
      'Message...',
      'Guest comment',
      'Reply to seller',
      'Leave a review',
      'Subject line',
      'Feedback inquiry',
      'Chat compose body',
    ])
      expect(prose.test(desc), desc).toBe(true);

    // Structured autocomplete tokens and single-line travel/identity fields match outside the deny-list.
    for (const token of ['given-name', 'family-name', 'shipping street-address', 'bday', 'postal-code', 'tel-national'])
      expect(structuredAc.test(token), token).toBe(true);
    for (const desc of [
      'firstName First Name',
      'lastName Last Name',
      'date_of_birth',
      'known_traveler_number',
      'ktn',
      'loyalty_id',
    ]) {
      expect(prose.test(desc), desc).toBe(false);
      expect(structured.test(desc), desc).toBe(true);
    }
    // Unlabeled input matches neither structured token nor field name so it stays treated as free text.
    expect(structuredAc.test('')).toBe(false);
    expect(structured.test('')).toBe(false);
  });
});

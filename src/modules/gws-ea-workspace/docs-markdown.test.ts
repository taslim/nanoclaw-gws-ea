import { describe, expect, it } from 'vitest';
import {
  assertValidDocsText,
  compileDocsBatchRequests,
  emptyTableCellStartIndex,
  MAX_MARKDOWN_BYTES,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  MarkdownValidationError,
  parseMarkdownForDocs,
  renderMarkdownHtml,
} from './docs-markdown.js';

describe('parseMarkdownForDocs', () => {
  it('parses headings, lists, links, reference links, autolinks, code, blockquotes, and GFM tables into one IR', () => {
    const md = [
      '# Trip Plan',
      '',
      'See [Hotel][h] and https://example.com/map with **bold** and `code`.',
      '',
      '| Option | Cost | Notes |',
      '| --- | --- | --- |',
      '| **Hotel A** | $420 | Near venue |',
      '| Hotel B | $310 | 15 min walk |',
      '',
      '- Pack bags',
      '  1. Passport',
      '  2. Charger',
      '',
      '> Leave by 8am',
      '',
      '```',
      'flight: BA284',
      '```',
      '',
      '---',
      '',
      '[h]: https://example.com/hotel?room=2&view=sea',
    ].join('\n');

    const parsed = parseMarkdownForDocs(md);
    expect(parsed.blocks.map((b) => b.kind)).toEqual([
      'heading',
      'paragraph',
      'table',
      'list',
      'blockquote',
      'code',
      'hr',
    ]);
    expect(parsed.links).toEqual(['https://example.com/hotel?room=2&view=sea', 'https://example.com/map']);
    expect(parsed.plainText).toContain('Hotel A\t$420\tNear venue');
    expect(parsed.plainText).toContain('Passport');
    expect(parsed.plainText).toContain('Leave by 8am');
  });

  it('sanitizes raw HTML, images, unsafe URLs, and credentialed URLs while decoding entities for privacy checks', () => {
    const md = [
      '<script>alert(1)</script><img src="https://evil.example/track.png">',
      '',
      '![Secret photo](https://evil.example/exfil.png)',
      '',
      '[bad](javascript:alert(1)) [creds](https://user:pass@example.com/a) [rel](/local/path) [ok](https://safe.example/doc)',
      '',
      '&#49;23 Secret Lane',
    ].join('\n');

    const parsed = parseMarkdownForDocs(md);
    expect(parsed.links).toEqual(['https://safe.example/doc']);
    expect(parsed.plainText).toContain('123 Secret Lane');
    expect(parsed.plainText).toContain('Secret photo');

    const html = renderMarkdownHtml(parsed);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('user:pass');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<a href="https://safe.example/doc"');
  });

  it('escapes HTML attributes independently from HTML text', () => {
    const parsed = parseMarkdownForDocs('[Click & "go"](https://example.com/search?a=1&b=2)');
    const html = renderMarkdownHtml(parsed);
    expect(html).toContain('href="https://example.com/search?a=1&amp;b=2"');
    expect(html).toContain('Click &amp; "go"');
  });

  it('rejects forbidden control characters, BMP private-use characters, lone surrogates, and excessive sizes', () => {
    expect(() => parseMarkdownForDocs('Hello \u0007 world')).toThrow(MarkdownValidationError);
    expect(() => parseMarkdownForDocs('Private \uE000 use')).toThrow(MarkdownValidationError);
    expect(() => parseMarkdownForDocs('Entity &#xE001; decoded')).toThrow(MarkdownValidationError);
    expect(() => assertValidDocsText('Bad \uD800 surrogate', 'title')).toThrow(MarkdownValidationError);
    expect(() => parseMarkdownForDocs('a'.repeat(MAX_MARKDOWN_BYTES + 1))).toThrow(MarkdownValidationError);

    const tooManyCols = `| ${Array.from({ length: MAX_TABLE_COLS + 1 }, (_, i) => `C${i}`).join(' | ')} |\n| ${Array.from({ length: MAX_TABLE_COLS + 1 }, () => '---').join(' | ')} |\n| ${Array.from({ length: MAX_TABLE_COLS + 1 }, () => 'x').join(' | ')} |`;
    expect(() => parseMarkdownForDocs(tooManyCols)).toThrow(MarkdownValidationError);

    const tooManyRows = ['| A |', '| --- |', ...Array.from({ length: MAX_TABLE_ROWS }, () => '| x |')].join('\n');
    expect(() => parseMarkdownForDocs(tooManyRows)).toThrow(MarkdownValidationError);
  });
});

describe('compileDocsBatchRequests', () => {
  it('computes documented Google Docs empty-table cell offsets and populates bottom-right to top-left', () => {
    expect(emptyTableCellStartIndex(1, 3, 0, 0)).toBe(5);
    expect(emptyTableCellStartIndex(1, 3, 0, 1)).toBe(7);
    expect(emptyTableCellStartIndex(1, 3, 0, 2)).toBe(9);
    expect(emptyTableCellStartIndex(1, 3, 1, 0)).toBe(12);
    expect(emptyTableCellStartIndex(1, 3, 1, 2)).toBe(16);

    const parsed = parseMarkdownForDocs(
      ['# Budget', '', '| Item | Cost |', '| --- | --- |', '| Flight ✈️ | **$900** |'].join('\n'),
    );
    const requests = compileDocsBatchRequests(parsed, {
      tabId: 't.0',
      mode: 'replace',
      bodyEndIndex: 12,
      trailingParagraphEmpty: false,
    });

    // Replace clears [1, 11), preserving the mandatory final newline at 11.
    expect(requests[0]).toEqual({
      deleteContentRange: { range: { startIndex: 1, endIndex: 11, tabId: 't.0' } },
    });

    // Table is inserted before heading (reverse block order) at baseIndex 1.
    const insertTableIdx = requests.findIndex((r) => 'insertTable' in r);
    expect(insertTableIdx).toBeGreaterThan(0);
    expect(requests[insertTableIdx]).toEqual({
      insertTable: { rows: 2, columns: 2, location: { index: 1, tabId: 't.0' } },
    });

    // Cells are populated in reverse order: (1,1)=12, (1,0)=10, (0,1)=7, (0,0)=5.
    const cellInserts = requests
      .slice(insertTableIdx + 1)
      .filter((r) => 'insertText' in r)
      .slice(0, 4)
      .map((r) => r.insertText as { location: { index: number }; text: string });
    expect(cellInserts).toEqual([
      { location: { index: 12, tabId: 't.0' }, text: '$900' },
      { location: { index: 10, tabId: 't.0' }, text: 'Flight ✈️' },
      { location: { index: 7, tabId: 't.0' }, text: 'Cost' },
      { location: { index: 5, tabId: 't.0' }, text: 'Item' },
    ]);

    // Header row is pinned and shaded at tableStartLocation = baseIndex + 1 = 2.
    expect(requests).toContainEqual(
      expect.objectContaining({
        updateTableRowStyle: expect.objectContaining({
          tableStartLocation: { index: 2, tabId: 't.0' },
          rowIndices: [0],
          tableRowStyle: { tableHeader: true, preventOverflow: true },
        }),
      }),
    );

    // Heading inserted right before table needs no extra trailing newline.
    const headingInsert = requests.find(
      (r) => 'insertText' in r && (r.insertText as { text: string }).text === 'Budget',
    );
    expect(headingInsert).toEqual({
      insertText: { location: { index: 1, tabId: 't.0' }, text: 'Budget' },
    });
  });

  it('tracks UTF-16 code-unit offsets accurately with emoji and applies list inline styles before bullets strip tabs', () => {
    const parsed = parseMarkdownForDocs('- 🎉 **Celebrate**\n  1. _Done_');
    const requests = compileDocsBatchRequests(parsed, {
      tabId: 't.1',
      mode: 'append',
      bodyEndIndex: 10,
      trailingParagraphEmpty: false,
    });

    // Append on a non-empty trailing paragraph inserts a separator newline at 9 -> baseIndex = 10.
    expect(requests[0]).toEqual({
      insertText: { location: { index: 9, tabId: 't.1' }, text: '\n' },
    });

    const listInsertIdx = requests.findIndex(
      (r) => 'insertText' in r && (r.insertText as { text: string }).text === '🎉 Celebrate\n\tDone',
    );
    expect(listInsertIdx).toBeGreaterThan(0);
    const bulletIdx = requests.findIndex((r) => 'createParagraphBullets' in r);
    expect(bulletIdx).toBeGreaterThan(listInsertIdx);

    // "🎉 " is 3 UTF-16 code units (2 for 🎉 + 1 for space), so "Celebrate" is [13, 22).
    const boldReqIdx = requests.findIndex(
      (r) =>
        'updateTextStyle' in r && (r.updateTextStyle as { textStyle?: { bold?: boolean } }).textStyle?.bold === true,
    );
    expect(boldReqIdx).toBeGreaterThan(listInsertIdx);
    expect(boldReqIdx).toBeLessThan(bulletIdx);
    expect(requests[boldReqIdx]).toEqual({
      updateTextStyle: {
        range: { startIndex: 13, endIndex: 22, tabId: 't.1' },
        textStyle: { bold: true },
        fields: 'bold',
      },
    });

    // Nested ordered item re-inserts its leading \t right before the override
    // createParagraphBullets so Google Docs preserves nesting level 1 instead of
    // flattening to level 0: "🎉 Celebrate\n" has length 13 -> "Done" is [23, 28),
    // becomes "\tDone" [23, 29) for the override, and strips back to [23, 28).
    const postRoot = requests.slice(bulletIdx);
    expect(postRoot).toEqual([
      {
        createParagraphBullets: {
          range: { startIndex: 10, endIndex: 29, tabId: 't.1' },
          bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE',
        },
      },
      {
        insertText: {
          location: { index: 23, tabId: 't.1' },
          text: '\t',
        },
      },
      {
        createParagraphBullets: {
          range: { startIndex: 23, endIndex: 29, tabId: 't.1' },
          bulletPreset: 'NUMBERED_DECIMAL_ALPHA_ROMAN',
        },
      },
    ]);
  });
});

describe('Markdown edge cases and Docs API regression checks', () => {
  it('resets the paragraph above a table when a table precedes a list and resets cell text style', () => {
    const parsed = parseMarkdownForDocs(
      ['Intro', '', '| A | B |', '| --- | --- |', '| 1 | 2 |', '', '- item one'].join('\n'),
    );
    const requests = compileDocsBatchRequests(parsed, {
      tabId: 't.0',
      mode: 'replace',
      bodyEndIndex: 2,
      trailingParagraphEmpty: true,
    });
    const tableIdx = requests.findIndex((r) => 'insertTable' in r);
    expect(tableIdx).toBeGreaterThan(0);
    // Immediately after insertTable, paragraph [1, 2) above the table is cleared of inherited bullets/styles.
    expect(requests[tableIdx + 1]).toEqual({
      deleteParagraphBullets: { range: { startIndex: 1, endIndex: 2, tabId: 't.0' } },
    });
    expect(requests[tableIdx + 2]).toMatchObject({
      updateParagraphStyle: {
        range: { startIndex: 1, endIndex: 2, tabId: 't.0' },
        paragraphStyle: { namedStyleType: 'NORMAL_TEXT', alignment: 'START' },
      },
    });
    // Every populated cell resets textStyle (including smallCaps and baselineOffset) before styling.
    const cellReset = requests.slice(tableIdx + 3).find((r) => 'updateTextStyle' in r);
    expect(cellReset).toMatchObject({
      updateTextStyle: {
        textStyle: { bold: false, smallCaps: false, baselineOffset: 'NONE' },
      },
    });
  });

  it('preserves nested tables, rules, HTML, code line breaks, and footnote labels without dropping content', () => {
    const md = [
      '> | Col1 | Col2 |',
      '> | --- | --- |',
      '> | secret | 2 |',
      '>',
      '> ---',
      '',
      '1. Run commands:',
      '',
      '   ```',
      '   cd app',
      '   npm i',
      '   ```',
      '',
      '[^1]:',
      '    - Footnote item',
    ].join('\n');

    const parsed = parseMarkdownForDocs(md);
    expect(parsed.plainText).toContain('Col1 | Col2');
    expect(parsed.plainText).toContain('secret | 2');
    expect(parsed.plainText).toContain('cd app\nnpm i');
    expect(parsed.plainText).toContain('[1]:');
    expect(parsed.plainText).toContain('Footnote item');

    const requests = compileDocsBatchRequests(parsed, {
      mode: 'replace',
      bodyEndIndex: 2,
      trailingParagraphEmpty: true,
    });
    // Code inside list item keeps line break via \v.
    const listInsert = requests.find(
      (r) => 'insertText' in r && (r.insertText as { text: string }).text.includes('cd app\vnpm i'),
    );
    expect(listInsert).toBeDefined();
  });

  it('handles <br> in table cells, collapses soft-wrapped prose lines, and preserves non-1 ordered list start', () => {
    const md = [
      'First line',
      'still same paragraph.',
      '',
      '| Name | Address |',
      '| --- | --- |',
      '| Cafe | Line 1<br/>Line 2 |',
      '',
      '5. Fifth step',
      '6. Sixth step',
    ].join('\n');

    const parsed = parseMarkdownForDocs(md);
    expect(parsed.plainText).toContain('First line still same paragraph.');
    expect(parsed.plainText).toContain('Line 1\nLine 2');
    expect(parsed.plainText).toContain('5. Fifth step');
    expect(parsed.plainText).toContain('6. Sixth step');

    const html = renderMarkdownHtml(parsed);
    expect(html).toContain('<p>First line still same paragraph.</p>');
    expect(html).toContain('Line 1<br>Line 2');
    expect(html).toContain('<ol start="5">');

    const requests = compileDocsBatchRequests(parsed, {
      mode: 'append',
      bodyEndIndex: 15,
      trailingParagraphEmpty: true,
    });
    // Appending to an empty trailing paragraph starts directly at bodyEndIndex - 1 without inserting a blank newline.
    expect(requests[0]).toEqual({
      deleteParagraphBullets: { range: { startIndex: 14, endIndex: 15 } },
    });
    // Non-1 ordered list uses literal ordinals rather than createParagraphBullets (which always restarts at 1).
    expect(requests.some((r) => 'createParagraphBullets' in r)).toBe(false);
    expect(
      requests.some(
        (r) => 'insertText' in r && (r.insertText as { text: string }).text.includes('5. Fifth step\n6. Sixth step'),
      ),
    ).toBe(true);
  });

  it('compiles adjacent tables, blockquotes, code blocks, and horizontal rules cleanly on an empty document', () => {
    const md = [
      '| A |',
      '| - |',
      '| 1 |',
      '',
      '| B |',
      '| - |',
      '| 2 |',
      '',
      '> Quoted',
      '',
      '```',
      'line1',
      'line2',
      '```',
      '',
      '---',
    ].join('\n');
    const parsed = parseMarkdownForDocs(md);
    const requests = compileDocsBatchRequests(parsed, {
      mode: 'replace',
      bodyEndIndex: 2,
      trailingParagraphEmpty: true,
    });
    // Replace on empty doc (bodyEndIndex === 2) emits no deleteContentRange.
    expect(requests.some((r) => 'deleteContentRange' in r)).toBe(false);
    expect(requests.filter((r) => 'insertTable' in r)).toHaveLength(2);
    // Multi-line code block stays one shaded paragraph via \v.
    expect(
      requests.some((r) => 'insertText' in r && (r.insertText as { text: string }).text === 'line1\vline2\n'),
    ).toBe(true);
  });

  it('preserves real ordinals across nested non-1 ordered lists and ordered lists inside blockquotes', () => {
    const nestedStart5 = parseMarkdownForDocs(['5. Five', '   1. sub one', '   2. sub two', '6. Six'].join('\n'));
    const reqs1 = compileDocsBatchRequests(nestedStart5, {
      mode: 'replace',
      bodyEndIndex: 2,
      trailingParagraphEmpty: true,
    });
    expect(
      reqs1.some(
        (r) =>
          'insertText' in r && (r.insertText as { text: string }).text === '5. Five\n1. sub one\n2. sub two\n6. Six',
      ),
    ).toBe(true);

    const nestedStart3 = parseMarkdownForDocs(
      ['1. Alpha', '2. Beta', '', '   3. Sub three', '   4. Sub four', '', '3. Gamma'].join('\n'),
    );
    const reqs2 = compileDocsBatchRequests(nestedStart3, {
      mode: 'replace',
      bodyEndIndex: 2,
      trailingParagraphEmpty: true,
    });
    expect(
      reqs2.some(
        (r) =>
          'insertText' in r &&
          (r.insertText as { text: string }).text === '1. Alpha\n2. Beta\n3. Sub three\n4. Sub four\n3. Gamma',
      ),
    ).toBe(true);

    const quotedOrdered = parseMarkdownForDocs(['> 1. first', '> 2. second', '> 3. third'].join('\n'));
    expect(quotedOrdered.plainText).toBe('1. first\n2. second\n3. third');
    const html = renderMarkdownHtml(quotedOrdered);
    expect(html).toContain('1. first');
    expect(html).toContain('2. second');
    expect(html).toContain('3. third');
  });

  it('preserves source order for continuation paragraphs around nested lists in HTML and Docs batches', () => {
    const parsed = parseMarkdownForDocs(['- Before', '  - Child', '', '  After', '- Next'].join('\n'));
    expect(parsed.plainText).toBe('Before\nChild\nAfter\nNext');

    const html = renderMarkdownHtml(parsed);
    expect(html).toContain('<ul><li>Before<ul><li>Child</li></ul><p>After</p></li><li>Next</li></ul>');

    const requests = compileDocsBatchRequests(parsed, {
      tabId: 't.0',
      mode: 'replace',
      bodyEndIndex: 2,
      trailingParagraphEmpty: true,
    });
    expect(
      requests.some(
        (r) => 'insertText' in r && (r.insertText as { text: string }).text === 'Before\n\tChild\nAfter\nNext',
      ),
    ).toBe(true);
    // Continuation "After" sits at post-strip range [14, 20) ("Before\n" = 7, "Child\n" = 6 -> 1+7+6=14, "After\n" = 6 -> 20).
    expect(requests).toContainEqual({
      deleteParagraphBullets: { range: { startIndex: 14, endIndex: 20, tabId: 't.0' } },
    });

    // A list item starting directly with a nested list keeps its own bullet so
    // the nested list and trailing continuation paragraph do not attach to the previous item.
    const nestedFirst = parseMarkdownForDocs(['- First', '- - Child', '', '  After', '- Next'].join('\n'));
    expect(renderMarkdownHtml(nestedFirst)).toContain(
      '<ul><li>First</li><li><ul><li>Child</li></ul><p>After</p></li><li>Next</li></ul>',
    );
    const nestedFirstReqs = compileDocsBatchRequests(nestedFirst, {
      tabId: 't.0',
      mode: 'replace',
      bodyEndIndex: 2,
      trailingParagraphEmpty: true,
    });
    expect(
      nestedFirstReqs.some(
        (r) => 'insertText' in r && (r.insertText as { text: string }).text === 'First\n\n\tChild\nAfter\nNext',
      ),
    ).toBe(true);
  });

  it('preserves list boundaries when adjacent nested ordered lists restart', () => {
    const parsed = parseMarkdownForDocs(['- Parent', '', '  3. Three', '', '  7) Seven'].join('\n'));
    expect(parsed.plainText).toBe('Parent\n3. Three\n7. Seven');

    const html = renderMarkdownHtml(parsed);
    expect(html).toContain(
      '<ul><li>Parent<ol start="3"><li>Three</li></ol><ol start="7"><li>Seven</li></ol></li></ul>',
    );

    const requests = compileDocsBatchRequests(parsed, {
      mode: 'replace',
      bodyEndIndex: 2,
      trailingParagraphEmpty: true,
    });
    expect(
      requests.some(
        (r) => 'insertText' in r && (r.insertText as { text: string }).text === '• Parent\n3. Three\n7. Seven',
      ),
    ).toBe(true);
  });

  it('preserves nesting depth when an unordered child list is nested inside an ordered parent list', () => {
    const parsed = parseMarkdownForDocs(['1. First', '   - Sub A', '   - Sub B', '2. Second'].join('\n'));
    const requests = compileDocsBatchRequests(parsed, {
      tabId: 't.0',
      mode: 'replace',
      bodyEndIndex: 2,
      trailingParagraphEmpty: true,
    });
    const firstBulletIdx = requests.findIndex((r) => 'createParagraphBullets' in r);
    expect(firstBulletIdx).toBeGreaterThan(0);
    // "First\n" (6) -> Sub A starts at 7, "Sub A\n" (6) -> Sub B starts at 13, "Sub B\n" (6) -> ends at 19.
    // Re-inserting \t at 13 and 7 expands the override range to [7, 21).
    expect(requests.slice(firstBulletIdx)).toEqual([
      {
        createParagraphBullets: {
          range: { startIndex: 1, endIndex: 28, tabId: 't.0' },
          bulletPreset: 'NUMBERED_DECIMAL_ALPHA_ROMAN',
        },
      },
      {
        insertText: {
          location: { index: 13, tabId: 't.0' },
          text: '\t',
        },
      },
      {
        insertText: {
          location: { index: 7, tabId: 't.0' },
          text: '\t',
        },
      },
      {
        createParagraphBullets: {
          range: { startIndex: 7, endIndex: 21, tabId: 't.0' },
          bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE',
        },
      },
    ]);
  });
});

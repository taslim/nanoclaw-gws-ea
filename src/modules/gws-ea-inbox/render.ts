/**
 * Email that reads like a person's. The agent writes markdown, its sign-off
 * included; the email carries it as minimal HTML and as plain text, with a
 * reply's quote below the way Gmail quotes.
 *
 * The HTML is micromark's, with GFM and with raw HTML escaped, inside one
 * `<div dir="ltr">`. The output is then narrowed: an image gives way to its
 * words, and a link whose target is not http(s) or mailto keeps only its
 * words. With raw HTML escaped, every tag in micromark's output is one
 * micromark wrote, in a fixed shape, so the narrowing reads that shape
 * directly.
 *
 * The plain text is read from the same markdown, parsed the same way into its
 * syntax tree (mdast), so it says what the HTML says, as a person types an
 * email: emphasis and code without their markers, and a link as "words
 * (address)" only for the links the HTML keeps.
 */
import type { FootnoteDefinition, Nodes, RootContent } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { compile, parse, postprocess, preprocess } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import { normalizeUri } from 'micromark-util-sanitize-uri';

import { resolveTimezone } from '../../timezone.js';
import { headerValue, oneLine, type Mailbox, type ParsedMail } from './mime.js';
import { BLOCKQUOTE, escapeHtml, originalHtml, plainToHtml } from './quoted-html.js';

export interface QuotedMessage {
  readonly from: Mailbox;
  readonly sentAt: Date;
  readonly timezone: string;
  /** Its readable text, its own quotes included. */
  readonly text: string;
  readonly html?: string;
}

export interface EmailContent {
  /** What the agent wrote, in markdown, its sign-off included. */
  readonly markdown: string;
  readonly quote?: QuotedMessage;
}

/** An email's body, as both parts of `multipart/alternative` carry it. */
export interface RenderedEmail {
  readonly text: string;
  readonly html: string;
}

const IMAGE = /<img src="[^"]*" alt="([^"]*)"[^>]*>/gu;
const LINK = /<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gu;
const LINK_TARGET = /^(?:https?|mailto):/iu;

type MarkdownEvent = ReturnType<typeof postprocess>[number];

/**
 * Every line ending inside a paragraph, outside code, becomes a hard break, as
 * in any mail client, so an address keeps its lines and a closing its
 * signature directly under it.
 */
function withLineBreaks(events: readonly MarkdownEvent[]): MarkdownEvent[] {
  const out: MarkdownEvent[] = [];
  let paragraphs = 0;
  let codeSpans = 0;
  for (const event of events) {
    const [kind, token, context] = event;
    const step = kind === 'enter' ? 1 : -1;
    if (token.type === 'paragraph') paragraphs += step;
    else if (token.type === 'codeText') codeSpans += step;
    else if (kind === 'enter' && token.type === 'lineEnding' && paragraphs > 0 && codeSpans === 0) {
      const previous = out[out.length - 1]?.[1].type;
      if (previous !== 'hardBreakEscape' && previous !== 'hardBreakTrailing') {
        const hardBreak: MarkdownEvent[1] = { type: 'hardBreakTrailing', start: token.start, end: token.start };
        out.push(['enter', hardBreak, context], ['exit', hardBreak, context]);
      }
    }
    out.push(event);
  }
  return out;
}

function markdownHtml(markdown: string): string {
  const events = postprocess(
    parse({ extensions: [gfm()] })
      .document()
      .write(preprocess()(markdown, undefined, true)),
  );
  return compile({ htmlExtensions: [gfmHtml()] })(withLineBreaks(events))
    .replace(IMAGE, '$1')
    .replace(LINK, (_link, href: string, words: string) =>
      LINK_TARGET.test(href) ? `<a href="${href}">${words}</a>` : words,
    );
}

// ---------------------------------------------------------------------------
// The plain-text part
// ---------------------------------------------------------------------------

/** A link as words and address, or the address alone when the words are the address, with or without its scheme. */
function linkText(words: string, url: string): string {
  if (!LINK_TARGET.test(url)) return words;
  // The address as the HTML part links it, its percent-escapes undone where they can be.
  let address = normalizeUri(url);
  try {
    address = decodeURI(address);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
  }
  if (words === '' || words === address) return address;
  return words === address.replace(/^(?:mailto:|https?:\/\/)/iu, '') ? words : `${words} (${address})`;
}

/** Every line after the first, indented under a list item's bullet. */
function indented(text: string, width: number): string {
  return text.replace(/\n(?=.)/gu, `\n${' '.repeat(width)}`);
}

function plainText(markdown: string): string {
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  // Every definition, wherever written, the first of a name counting; and every footnote call, in the
  // document's order, as micromark numbers them, a call written inside a footnote's own text included.
  const links = new Map<string, string>();
  const notes = new Map<string, FootnoteDefinition>();
  const calls = new Map<string, number>();
  const read = (node: Nodes): void => {
    if (node.type === 'definition' && !links.has(node.identifier)) links.set(node.identifier, node.url);
    if (node.type === 'footnoteDefinition' && !notes.has(node.identifier)) notes.set(node.identifier, node);
    if (node.type === 'footnoteReference') calls.set(node.identifier, (calls.get(node.identifier) ?? 0) + 1);
    if ('children' in node) node.children.forEach(read);
  };
  read(tree);

  const inline = (node: Nodes): string => {
    switch (node.type) {
      case 'text':
      case 'html':
        return node.value;
      case 'inlineCode':
        return node.value.replace(/\n/gu, ' ');
      case 'break':
        return '\n';
      case 'image':
      case 'imageReference':
        return node.alt ?? '';
      case 'link':
        return linkText(node.children.map(inline).join(''), node.url);
      case 'linkReference':
        return linkText(node.children.map(inline).join(''), links.get(node.identifier) ?? '');
      case 'footnoteReference':
        return String([...calls.keys()].indexOf(node.identifier) + 1);
      default:
        return 'children' in node ? node.children.map(inline).join('') : '';
    }
  };

  const block = (node: RootContent): string => {
    switch (node.type) {
      case 'list': {
        // A loose list, its items written apart, keeps them apart.
        const apart = node.spread === true || node.children.some((item) => item.spread === true) ? '\n\n' : '\n';
        return node.children
          .map((item, index) => {
            const bullet = node.ordered === true ? `${(node.start ?? 1) + index}. ` : '- ';
            const check = item.checked === true ? '[x] ' : item.checked === false ? '[ ] ' : '';
            return bullet + indented(check + blocks(item.children).join(apart), bullet.length);
          })
          .join(apart);
      }
      case 'blockquote':
        return blocks(node.children)
          .join('\n\n')
          .split('\n')
          .map((line) => (line === '' ? '>' : `> ${line}`))
          .join('\n');
      case 'code':
        return node.value;
      case 'thematicBreak':
        return '---';
      case 'table': {
        // Every row has the header's columns, as in the HTML part: extra cells dropped, missing ones empty.
        const columns = node.children[0]?.children.length ?? 0;
        return node.children
          .map((row) => Array.from({ length: columns }, (_, column) => row.children[column]))
          .map((cells) => cells.map((cell) => (cell === undefined ? '' : inline(cell).trim())).join(' | '))
          .join('\n');
      }
      case 'definition':
      case 'footnoteDefinition':
        return '';
      default:
        return inline(node).trim();
    }
  };
  const blocks = (nodes: readonly RootContent[]): string[] => nodes.map(block).filter((text) => text !== '');

  const body = blocks(tree.children);
  const footnotes = [...calls].flatMap(([identifier, called], index) => {
    const note = notes.get(identifier);
    if (note === undefined) return [];
    const back = Array.from({ length: called }, (_, call) => (call === 0 ? '↩' : `↩${call + 1}`)).join(' ');
    const said = blocks(note.children);
    const bullet = `${index + 1}. `;
    return [
      bullet + indented([...said.slice(0, -1), `${said.at(-1) ?? ''} ${back}`.trim()].join('\n\n'), bullet.length),
    ];
  });
  return [...body, ...(footnotes.length === 0 ? [] : ['Footnotes', footnotes.join('\n\n')])].join('\n\n');
}

// ---------------------------------------------------------------------------
// The email
// ---------------------------------------------------------------------------

function quotedLines(text: string): string[] {
  return Array.from(text.replace(/\r\n?/gu, '\n'), (character) => {
    const code = character.codePointAt(0) ?? 0;
    return character !== '\n' && character !== '\t' && (code <= 0x1f || code === 0x7f) ? ' ' : character;
  })
    .join('')
    .trim()
    .split('\n')
    .map((line) => line.trimEnd());
}

function writer(mailbox: Mailbox, html = false): string {
  const name = oneLine(mailbox.displayName ?? '');
  const address = mailbox.address;
  if (!html) return name === '' ? address : `${name} <${address}>`;
  const link = `<a href="mailto:${escapeHtml(address)}">${escapeHtml(address)}</a>`;
  return name === '' ? link : `${escapeHtml(name)} &lt;${link}&gt;`;
}

function mailTime(date: Date, timezone: string): string {
  const timeZone = resolveTimezone(timezone);
  const day = date.toLocaleDateString('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  const time = date.toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true });
  return `${day} at ${time}`;
}

export function quotedBy(quote: QuotedMessage, html = false): string {
  return `On ${mailTime(quote.sentAt, quote.timezone)}, ${writer(quote.from, html)} wrote:`;
}

export function renderEmail(content: EmailContent): RenderedEmail {
  const markdown = content.markdown.replace(/\r\n?/gu, '\n').trim();
  const body = markdownHtml(markdown).trimEnd();
  let text = plainText(markdown);
  let html = `<div dir="ltr">\n${body}\n</div>`;
  const quote = content.quote;
  if (quote !== undefined) {
    const lines = quotedLines(quote.text);
    text += `\n\n${quotedBy(quote)}\n\n${lines.map((line) => (line === '' ? '>' : `> ${line}`)).join('\n')}`;
    html +=
      `\n<br>\n<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">${quotedBy(quote, true)}<br></div>` +
      `${BLOCKQUOTE}${originalHtml(quote.html) ?? plainToHtml(lines)}</blockquote></div>`;
  }
  return { text, html };
}

/** Only visible message headers belong in a forward. None participates in the new envelope. */
export function renderForward(
  mail: ParsedMail,
  note: string,
  timezone: string,
  inline: ReadonlyMap<string, string>,
): RenderedEmail {
  const intro = note ? renderEmail({ markdown: note }) : undefined;
  const date = Date.parse(headerValue(mail.headers, 'Date') ?? '');
  const sentAt = Number.isNaN(date) ? mail.receivedAt : new Date(date);
  const fields = [
    '---------- Forwarded message ---------',
    ...(mail.from ? [`From: ${writer(mail.from)}`] : []),
    ...(sentAt ? [`Date: ${mailTime(sentAt, timezone)}`] : []),
    `Subject: ${oneLine(mail.subject)}`,
    ...(mail.to.length ? [`To: ${mail.to.map((m) => writer(m)).join(', ')}`] : []),
    ...(mail.cc.length ? [`Cc: ${mail.cc.map((m) => writer(m)).join(', ')}`] : []),
  ];
  return {
    text: [intro?.text, fields.join('\n'), mail.text].filter(Boolean).join('\n\n'),
    html:
      (intro ? intro.html + '<br>' : '') +
      `<div class="gmail_quote"><div dir="ltr" class="gmail_attr">${fields.map(escapeHtml).join('<br>')}<br><br></div>` +
      (originalHtml(mail.html, inline) ?? plainToHtml(quotedLines(mail.text))) +
      '</div>',
  };
}

/** Email from Gmail is untrusted. Rebuild from parsed nodes, never splice the original markup into a send. */
import { parse, type DefaultTreeAdapterMap } from 'parse5';

const STRUCTURE = new Set([
  'a',
  'b',
  'blockquote',
  'br',
  'caption',
  'code',
  'dd',
  'del',
  'div',
  'dl',
  'dt',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'li',
  'ol',
  'p',
  'pre',
  's',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
]);
const SKIP = new Set([
  'head',
  'script',
  'style',
  'template',
  'noscript',
  'iframe',
  'object',
  'embed',
  'textarea',
  'select',
  'button',
  'title',
]);
const QUOTE_STYLE = 'margin:0 0 0 .8ex;border-left:1px #ccc solid;padding-left:1ex';
export const BLOCKQUOTE = `<blockquote class="gmail_quote" style="${QUOTE_STYLE}">`;

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/gu, (character) =>
    character === '&' ? '&amp;' : character === '<' ? '&lt;' : character === '>' ? '&gt;' : '&quot;',
  );
}

/** Share the expansion limit across repaired HTML runs and all body parts of one message. */
export function quoteBudget() {
  return { remaining: 2_000_000 };
}

/** Restore the quote depth of a plain-text message, including earlier replies from text-only clients. */
export function plainToHtml(lines: readonly string[], budget = quoteBudget()): string {
  let depth = 0;
  const parts: string[] = [];
  for (const line of lines) {
    const prefix = /^(?:>[ \t]?){1,64}/u.exec(line)?.[0] ?? '';
    const next = prefix.split('>').length - 1;
    if (next > depth) {
      // Charge the closing tags now, before allocating the styled opening tags.
      const cost = (next - depth) * (BLOCKQUOTE.length + '</blockquote>'.length);
      if (cost > budget.remaining) return lines.map(escapeHtml).join('<br>\n');
      budget.remaining -= cost;
      parts.push(BLOCKQUOTE.repeat(next - depth));
    } else if (next < depth) parts.push('</blockquote>'.repeat(depth - next));
    else if (parts.length > 0) parts.push('<br>\n');
    parts.push(escapeHtml(line.slice(prefix.length)));
    depth = next;
  }
  return parts.join('') + '</blockquote>'.repeat(depth);
}

/**
 * Older replies wrote a literal > into the HTML at each quote level.
 * Only reinterpret plain runs separated by breaks. Preserve code and preformatted text.
 */
function flattenedQuote(
  node: DefaultTreeAdapterMap['element'],
  budget: ReturnType<typeof quoteBudget>,
): string | undefined {
  if (!['body', 'div', 'blockquote'].includes(node.tagName)) return undefined;
  if (!node.childNodes.every((child) => 'value' in child || child.nodeName === 'br')) return undefined;
  // Only a rendered break creates a line here. Newlines in HTML source are spaces.
  const lines = node.childNodes
    .map((child) => ('value' in child ? child.value.replace(/[\t\r\n ]+/gu, ' ') : '\n'))
    .join('')
    .split('\n')
    .map((line) => line.trimStart());
  if ((node.tagName !== 'blockquote' && lines.length === 1) || !lines.some((line) => line.startsWith('> ')))
    return undefined;
  return plainToHtml(lines, budget);
}

/**
 * Retain structure, genuine quote boundaries and safe links. No remote image requests,
 * event handlers, original CSS, arbitrary classes, forms or foreign markup. Only the
 * host can supply the replacement Content-IDs for a forward's actual inline files.
 */
export function originalHtml(
  source: string | undefined,
  inline?: ReadonlyMap<string, string>,
  budget = quoteBudget(),
): string | undefined {
  if (!source || source.length > 2_000_000) return undefined;
  let tooDeep = false;
  function visit(node: DefaultTreeAdapterMap['node'], depth: number, verbatim = false): string {
    if (depth > 128) {
      tooDeep = true;
      return '';
    }
    if ('value' in node) return escapeHtml(node.value);
    if (!('childNodes' in node)) return '';
    const literal = verbatim || node.nodeName === 'pre' || node.nodeName === 'code';
    const children = () =>
      (!literal && 'tagName' in node ? flattenedQuote(node, budget) : undefined) ??
      node.childNodes.map((child) => visit(child, depth + 1, literal)).join('');
    if (!('tagName' in node)) return children();
    const tag = node.tagName;
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || SKIP.has(tag)) return '';
    const attr = (name: string) => node.attrs.find((a) => a.name === name)?.value;
    if (
      attr('hidden') !== undefined ||
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu.test(attr('style') ?? '')
    )
      return '';
    if (tag === 'img') {
      const alt = escapeHtml(attr('alt') ?? '');
      const cid = /^cid:(.+)$/iu.exec(attr('src') ?? '')?.[1];
      const id = cid && inline?.get(cid);
      return id ? `<img src="cid:${escapeHtml(id)}" alt="${alt}">` : alt;
    }
    if (!STRUCTURE.has(tag)) return children();
    if (tag === 'br' || tag === 'hr') return `<${tag}>`;
    if (tag === 'a') {
      const href = attr('href')?.trim() ?? '';
      const url = /^(?:https?:\/\/|mailto:)/iu.test(href) && URL.parse(href);
      return url ? `<a href="${escapeHtml(url.href)}">${children()}</a>` : children();
    }
    if (tag === 'blockquote') return BLOCKQUOTE + children() + '</blockquote>';
    let attrs = '';
    const dir = attr('dir');
    if (dir === 'ltr' || dir === 'rtl' || dir === 'auto') attrs += ` dir="${dir}"`;
    if (tag === 'div') {
      const classes = attr('class')?.split(/\s+/u);
      if (classes?.includes('gmail_quote')) attrs += ' class="gmail_quote gmail_quote_container"';
      else if (classes?.includes('gmail_attr')) attrs += ' class="gmail_attr"';
    }
    if (tag === 'td' || tag === 'th') {
      for (const name of ['colspan', 'rowspan']) {
        const value = attr(name) ?? '';
        if (/^[1-9]\d{0,2}$/u.test(value)) attrs += ` ${name}="${value}"`;
      }
    }
    return `<${tag}${attrs}>${children()}</${tag}>`;
  }
  const html = visit(parse(source), 0).trim();
  return tooDeep || !html.replace(/<(?!img\b)[^>]*>/gu, '').trim() ? undefined : html;
}

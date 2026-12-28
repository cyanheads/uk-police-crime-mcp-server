/**
 * @fileoverview Converts the HTML fields data.police.uk serves (neighbourhood
 * descriptions, priority issues and actions, event descriptions) to plain text:
 * web links retained, cell boundaries to spaces, block ends to newlines, entities decoded, invisible characters
 * removed, blank-line runs collapsed, in time linear in the input. The result is
 * what `structuredContent` carries.
 * @module services/police-api/html-to-text
 */

import { NAMED_ENTITIES } from './html-entities.js';
import { webUrl } from './web-url.js';

/** A comment, or the opening of an element whose content is never text. */
const NON_TEXT_OPENER = /<!--|<(script|style|template)\b/gi;
/** The closing tag of an element whose content is never text. */
const NON_TEXT_CLOSER = /<\/(script|style|template)\s*>/gi;
/**
 * The rest of a tag after its name's first letter, through its closing `>`. A
 * quote opens an attribute value only after `=`, as in HTML, and a `>` inside
 * that value does not close the tag; a tag whose quoted value never closes ends
 * at its first `>`. A run of plain characters is taken whole (`(?=(…))\1` is an
 * atomic group) and the alternatives cannot overlap, so a failed match never
 * backtracks. Applied through {@link renderTags} only, which keeps a `>` ahead
 * of every `<` it scans.
 */
const TAG_REST = String.raw`(?:(?:(?=([^>=]+))\1|=\s*"[^"]*"|=\s*'[^']*'|=(?!\s*["']))*>|[^>]*>)`;
/** `<br>` (with or without attributes) and the end of every block element become a line break. */
const BREAK_TAG = /^<br\b|^<\/(?:p|li|div|h[1-6]|tr|ul|ol|table|blockquote|section|article)\s*>/i;
/** A tag: `<` followed by a letter, `/` or `!` — so a bare `a < b` in text survives. */
const TAGS = new RegExp(String.raw`<\/?[a-z!]${TAG_REST}`, 'gi');
const ENTITIES = /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi;

/**
 * Code points an entity is never decoded to: controls other than LF, format
 * characters other than the zero-width non-joiner and joiner, surrogates and
 * noncharacters. An entity whose result holds one stays as written, visible.
 */
const UNDECODED = /^[[\p{Cc}\p{Cf}\p{Cs}\p{Noncharacter_Code_Point}]--[\n\u{200C}\u{200D}]]$/v;

/**
 * Controls and format characters removed from the text, as `content[]` removes
 * them: everything but the zero-width non-joiner and joiner, which scripts and
 * emoji sequences need, and tab, vertical tab and form feed, which the
 * whitespace collapse turns into spaces.
 */
const INVISIBLE = /[[\p{Cc}\p{Cf}]--[\t\v\f\u{200C}\u{200D}]]/gv;

/** `chars`, or the entity as written when any of its code points is {@link UNDECODED}. */
const decodedOr = (chars: string, match: string): string =>
  [...chars].some((char) => UNDECODED.test(char)) ? match : chars;

/** A numeric entity, or a named one looked up case-sensitively; an unknown name stays as written. */
function decodeEntity(match: string, body: string): string {
  if (body.startsWith('#')) {
    const hex = body[1] === 'x' || body[1] === 'X';
    const codePoint = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (codePoint > 0x10ffff) return match;
    return decodedOr(String.fromCodePoint(codePoint), match);
  }
  const named = NAMED_ENTITIES.get(body);
  return named === undefined ? match : decodedOr(named, match);
}

/**
 * Names and other plain fields can have multiple encoding layers. Reduce a
 * reference when its semicolon arrives, so another layer can use the decoded
 * ampersand without scanning the entire string again. Never parse the result
 * as markup. Unrecognised references stay visible.
 */
export function decodePlainText(value: string): string {
  if (!value.includes('&') || !value.includes(';')) return value;
  const chars: string[] = [];
  const starts: number[] = [];
  for (let char of value) {
    while (char === ';') {
      const start = starts.pop();
      if (start === undefined) break;
      const body = chars.slice(start + 1).join('');
      const entity = `&${body};`;
      const decoded =
        /^#(?:x[0-9a-f]+|\d+)$/i.test(body) || NAMED_ENTITIES.has(body)
          ? decodeEntity(entity, body)
          : entity;
      if (decoded === entity) {
        starts.length = 0;
        break;
      }
      chars.length = start;
      char = decoded;
    }
    if (char === '&') starts.push(chars.length);
    chars.push(char);
  }
  return chars.join('');
}

/**
 * Drops comments and `script`, `style` and `template` elements with their
 * content in one forward scan. Each opener closes at the first `-->` or matching
 * closing tag after it; an opener that never closes drops the rest of the text,
 * as a browser does.
 */
function dropNonText(html: string): string {
  let text = '';
  let from = 0;
  NON_TEXT_OPENER.lastIndex = 0;
  for (let open = NON_TEXT_OPENER.exec(html); open; open = NON_TEXT_OPENER.exec(html)) {
    text += html.slice(from, open.index);
    from = closeOf(html, open);
    if (from === -1) return text;
    NON_TEXT_OPENER.lastIndex = from;
  }
  return text + html.slice(from);
}

/** The index just past what closes `open` (a comment opener or an element opener), or -1 when nothing does. */
function closeOf(html: string, open: RegExpExecArray): number {
  const name = open[1]?.toLowerCase();
  if (name === undefined) {
    const end = html.indexOf('-->', open.index + 4);
    return end === -1 ? -1 : end + 3;
  }
  const tagEnd = html.indexOf('>', open.index);
  if (tagEnd === -1) return -1;
  NON_TEXT_CLOSER.lastIndex = tagEnd + 1;
  for (let close = NON_TEXT_CLOSER.exec(html); close; close = NON_TEXT_CLOSER.exec(html)) {
    if (close[1]?.toLowerCase() === name) return NON_TEXT_CLOSER.lastIndex;
  }
  return -1;
}

/** Consume whole attributes so data-href and quoted text cannot supply the destination. */
function anchorUrl(tag: string): string | undefined {
  const attribute = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/y;
  attribute.lastIndex = 2;
  for (let part = attribute.exec(tag); part; part = attribute.exec(tag)) {
    if (part[1]?.toLowerCase() !== 'href') continue;
    const value = part[2] ?? part[3] ?? part[4];
    return webUrl(value?.replace(ENTITIES, decodeEntity));
  }
  return undefined;
}

const address = (text: string) =>
  text.replace(/^(?:https?:\/\/)?(?:www\.)?/i, '').replace(/\/$/, '');

/** Only scan tags up to the last >. A run of unclosed openers after it is plain text. */
function renderTags(html: string): string {
  const text = html.slice(0, html.lastIndexOf('>') + 1);
  const parts: string[] = [];
  let from = 0;
  let link: { url: string; start: number } | undefined;
  for (const { 0: tag, index } of text.matchAll(TAGS)) {
    parts.push(html.slice(from, index).replace(ENTITIES, decodeEntity));
    from = index + tag.length;
    if (BREAK_TAG.test(tag)) parts.push('\n');
    else if (/^<\/?t[dh](?=[\s/>])/i.test(tag)) parts.push(' ');
    else if (/^<a(?=[\s>])/i.test(tag)) {
      const url = anchorUrl(tag);
      link = url ? { url, start: parts.length } : undefined;
    } else if (link && /^<\/a\s*>$/i.test(tag)) {
      const label = parts.slice(link.start).join('').replace(INVISIBLE, '').trim();
      if (label && address(label) !== address(link.url)) parts.push(` (${link.url})`);
      link = undefined;
    }
  }
  parts.push(html.slice(from).replace(ENTITIES, decodeEntity));
  return parts.join('');
}

/**
 * Converts an upstream HTML fragment to plain text. Returns `undefined` for a
 * missing value or one with no text left after conversion.
 */
export function htmlToText(html: string | null | undefined): string | undefined {
  if (html == null) return;
  const text = renderTags(dropNonText(html))
    .replace(/\r\n?|\u{85}/gu, '\n')
    .split('\n')
    .map((line) => line.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text === '' ? undefined : text;
}

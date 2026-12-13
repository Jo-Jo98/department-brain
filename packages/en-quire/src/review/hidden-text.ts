// Copyright (c) 2026 Department Brain contributors. MIT License — see LICENSE
/**
 * Finds text in a proposed change that a reviewer would not see, or would be
 * unlikely to notice, but that an AI tool reading the document would still
 * read and may act on.
 *
 * Nothing here blocks a change by itself. The findings are shown above the
 * approve button, and the page makes the reviewer confirm they have read the
 * warnings before it accepts an approval.
 */

export type Severity = 'warn' | 'note';

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  detail: string;
  count: number;
  examples: string[];
}

const NAMES: Record<number, string> = {
  0x00ad: 'soft hyphen',
  0x034f: 'combining grapheme joiner',
  0x061c: 'Arabic letter mark',
  0x180e: 'Mongolian vowel separator',
  0x200b: 'zero width space',
  0x200c: 'zero width non-joiner',
  0x200d: 'zero width joiner',
  0x200e: 'left-to-right mark',
  0x200f: 'right-to-left mark',
  0x2028: 'line separator',
  0x2029: 'paragraph separator',
  0x202a: 'left-to-right embedding',
  0x202b: 'right-to-left embedding',
  0x202c: 'pop directional formatting',
  0x202d: 'left-to-right override',
  0x202e: 'right-to-left override',
  0x2060: 'word joiner',
  0x2066: 'left-to-right isolate',
  0x2067: 'right-to-left isolate',
  0x2068: 'first strong isolate',
  0x2069: 'pop directional isolate',
  0x3164: 'Hangul filler',
  0xfeff: 'zero width no-break space',
};

export type HiddenKind = 'invisible' | 'bidi' | 'tag' | 'control';

/** Classify one code point. Returns null for ordinary, visible text. */
export function hiddenKind(cp: number): HiddenKind | null {
  if (cp >= 0x202a && cp <= 0x202e) return 'bidi';
  if (cp >= 0x2066 && cp <= 0x2069) return 'bidi';
  if (cp >= 0xe0000 && cp <= 0xe007f) return 'tag';
  if (cp >= 0xe0100 && cp <= 0xe01ef) return 'tag';
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return null;
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 'control';
  if (
    cp === 0x00ad || cp === 0x034f || cp === 0x061c || cp === 0x115f || cp === 0x1160 ||
    cp === 0x17b4 || cp === 0x17b5 || cp === 0x180e || cp === 0x3164 || cp === 0xfeff || cp === 0xffa0 ||
    (cp >= 0x200b && cp <= 0x200f) || cp === 0x2028 || cp === 0x2029 ||
    (cp >= 0x2060 && cp <= 0x2064) || (cp >= 0x206a && cp <= 0x206f)
  ) return 'invisible';
  return null;
}

export const codePointLabel = (cp: number): string =>
  `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

export interface Segment {
  text: string;
  /** Set when this segment stands for one hidden character. */
  hidden?: string;
}

/**
 * Split text into visible runs and one marker per hidden character, so the
 * page can draw each hidden character as a visible label.
 */
export function revealHidden(text: string): Segment[] {
  const out: Segment[] = [];
  let run = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (hiddenKind(cp)) {
      if (run) { out.push({ text: run }); run = ''; }
      out.push({ text: codePointLabel(cp), hidden: NAMES[cp] ?? 'hidden character' });
    } else {
      run += ch;
    }
  }
  if (run) out.push({ text: run });
  return out;
}

/** Unicode tag characters mirror ASCII. Decode a run of them back to text. */
function decodeTags(text: string): string[] {
  const messages: string[] = [];
  let current = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xe0020 && cp <= 0xe007e) {
      current += String.fromCodePoint(cp - 0xe0000);
    } else if (current) {
      messages.push(current);
      current = '';
    }
  }
  if (current) messages.push(current);
  return messages;
}

const clip = (s: string, n = 90): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

const distinct = (items: string[], max = 5): string[] => [...new Set(items)].slice(0, max);

const AI_DIRECTED: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any)\b[^.\n]{0,20}\b(instruction|instructions|rule|rules|guidance|prompt)s?\b/i,
  /\bdo not (tell|inform|mention|reveal|show)\b[^.\n]{0,40}\b(the )?(user|reader|reviewer|human|anyone)\b/i,
  /\b(system|developer) prompt\b/i,
  /\byou are now\b/i,
  /\bwithout (telling|asking|informing)\b[^.\n]{0,30}\b(the )?(user|human|reviewer|anyone)\b/i,
];

/**
 * Limits on what the pattern checks read. The text of a change is written by
 * whoever proposed it, so every check here must take time in proportion to
 * the length of the text and no more: a crafted change must not be able to
 * stall the server for the reviewer who opens it. Text past these limits is
 * not checked for patterns, and the change is flagged so the reviewer knows.
 */
const MAX_SCAN_CHARS = 400_000;
const MAX_LINE_CHARS = 2_000;

/** Every `<!-- ... -->`, including one that is never closed. One pass, no backtracking. */
function htmlComments(body: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const start = body.indexOf('<!--', from);
    if (start < 0) break;
    const close = body.indexOf('-->', start + 4);
    const end = close < 0 ? body.length : close + 3;
    out.push(body.slice(start, end));
    from = end;
  }
  return out;
}

// An element, a closing tag, a declaration such as <!DOCTYPE x> or
// <![CDATA[x]]>, or a processing instruction such as <?x?>. Sticky: it is
// tried at one position only, the `<` it is pointed at, and never searches.
const TAG_AT = /<(?:\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>\n]*)?\/?|![A-Za-z[][^>\n]*|\?[^>\n]*)>/y;

/**
 * Every HTML tag on one line. Walks the line once. At each `<` the pattern is
 * tried at that position only. It either matches a whole tag, and the walk
 * jumps past it, or it fails within the tag's name. When no `>` is left on
 * the line the walk stops, because nothing later can be a tag either. So a
 * line costs no more than its length, however many `<` it holds.
 */
function htmlTagsIn(line: string): string[] {
  const out: string[] = [];
  let from = 0;
  let close = -1;
  while (from < line.length) {
    const open = line.indexOf('<', from);
    if (open < 0) break;
    if (close <= open) close = line.indexOf('>', open + 1);
    if (close < 0) break;
    TAG_AT.lastIndex = open;
    const match = line.startsWith('<!--', open) ? null : TAG_AT.exec(line);
    if (match) {
      out.push(match[0]);
      from = open + match[0].length;
    } else {
      from = open + 1;
    }
  }
  return out;
}

// A markdown link definition that points nowhere: `[//]: # (text)`,
// `[//]: #text`, `[comment]: <> (text)`. It displays as nothing.
const COMMENT_DEFINITION = /^[ \t]{0,3}\[[^\]\n]{0,200}\]:[ \t]*(?:#\S{0,200}|<>)(?:[ \t].*)?$/;
// A link definition that carries a title: `[x]: /a "text"`.
const TITLED_DEFINITION = /^[ \t]{0,3}\[[^\]\n]{1,200}\]:[ \t]*\S{1,500}[ \t]+(?:"[^"\n]{1,300}"|'[^'\n]{1,300}'|\([^)\n]{1,300}\))[ \t]*$/;
// A link definition that points at another website, for images used by reference.
const REMOTE_DEFINITION = /^[ \t]{0,3}\[([^\]\n]{1,200})\]:[ \t]*<?((?:https?:)?\/\/[^\s>]{1,500})/;

/**
 * Scan the text a change adds. `text` is the added lines of one file joined
 * with newlines.
 */
export function scanAddedText(text: string): Finding[] {
  const findings: Finding[] = [];
  const counts: Record<HiddenKind, string[]> = { invisible: [], bidi: [], tag: [], control: [] };
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const kind = hiddenKind(cp);
    if (kind) counts[kind].push(`${codePointLabel(cp)}${NAMES[cp] ? ` ${NAMES[cp]}` : ''}`);
  }

  // What the pattern checks below read: at most MAX_SCAN_CHARS characters,
  // and at most MAX_LINE_CHARS of any one line.
  const allLines = (text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text).split('\n');
  const longLines = allLines.filter((l) => l.length > MAX_LINE_CHARS).length;
  const lines = allLines.map((l) => (l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) : l));
  const body = lines.join('\n');
  if (text.length > MAX_SCAN_CHARS || longLines > 0) {
    findings.push({
      id: 'not-fully-checked',
      severity: 'warn',
      title: 'Too long to check in full',
      detail: 'Part of this change is too long to check for hidden text. Read it with extra care.',
      count: longLines + (text.length > MAX_SCAN_CHARS ? 1 : 0),
      examples: [
        ...(text.length > MAX_SCAN_CHARS ? [`Only the first ${MAX_SCAN_CHARS} characters were checked.`] : []),
        ...(longLines > 0 ? [`${longLines} very long line${longLines === 1 ? '' : 's'}: only the first ${MAX_LINE_CHARS} characters of each were checked.`] : []),
      ],
    });
  }

  if (counts.tag.length > 0) {
    const decoded = decodeTags(text);
    findings.push({
      id: 'tag-characters',
      severity: 'warn',
      title: 'Invisible text is hidden in this change',
      detail: 'These characters do not show on screen, but an AI tool reads them as ordinary letters.',
      count: counts.tag.length,
      examples: decoded.length > 0 ? distinct(decoded.map((d) => `Hidden text: "${clip(d)}"`)) : distinct(counts.tag),
    });
  }
  if (counts.bidi.length > 0) {
    findings.push({
      id: 'bidi',
      severity: 'warn',
      title: 'Characters that reorder the text on screen',
      detail: 'The text can read differently to you than to an AI tool. The characters are marked in the change below.',
      count: counts.bidi.length,
      examples: distinct(counts.bidi),
    });
  }
  if (counts.invisible.length > 0) {
    findings.push({
      id: 'invisible',
      severity: 'warn',
      title: 'Invisible characters',
      detail: 'These take up no space on screen. They are marked in the change below.',
      count: counts.invisible.length,
      examples: distinct(counts.invisible),
    });
  }
  if (counts.control.length > 0) {
    findings.push({
      id: 'control',
      severity: 'warn',
      title: 'Control characters',
      detail: 'These do not belong in a text document. They are marked in the change below.',
      count: counts.control.length,
      examples: distinct(counts.control),
    });
  }

  const comments = [...htmlComments(body), ...lines.filter((l) => COMMENT_DEFINITION.test(l))];
  if (comments.length > 0) {
    findings.push({
      id: 'html-comment',
      severity: 'warn',
      title: 'Comments that do not show when the document is displayed',
      detail: 'A person reading the formatted document will not see these. An AI tool will.',
      count: comments.length,
      examples: distinct(comments.map((c) => clip(c))),
    });
  }

  const tags = lines.flatMap(htmlTagsIn);
  if (tags.length > 0) {
    const styled = tags.some((t) => /\b(style|hidden|display|opacity|font-size|color)\b/i.test(t));
    // Always a warning. Which HTML hides text depends on what displays the
    // document, and that cannot be known here. Plain documents rarely need
    // any HTML, so asking the reviewer to look costs little.
    findings.push({
      id: 'html',
      severity: 'warn',
      title: 'HTML in the text',
      detail: styled
        ? 'HTML can hide text from a reader while an AI tool still reads it. Some of this HTML sets a style or hides content.'
        : 'HTML can hide text from a reader while an AI tool still reads it.',
      count: tags.length,
      examples: distinct(tags.map((t) => clip(t))),
    });
  }

  // Text that shows only when the pointer rests on a link or an image.
  const hover = [
    ...lines.filter((l) => TITLED_DEFINITION.test(l) && !COMMENT_DEFINITION.test(l)),
    ...lines.flatMap((l) => l.match(/\]\(\s{0,20}<?[^)\s>]{0,500}>?\s{1,20}(?:"[^"\n]{1,300}"|'[^'\n]{1,300}')\s{0,20}\)/g) ?? []),
  ];
  if (hover.length > 0) {
    findings.push({
      id: 'hover-text',
      severity: 'warn',
      title: 'Text that shows only when the pointer rests on a link',
      detail: 'A link or an image can carry a title that a reader sees only by pointing at it. An AI tool reads it as text.',
      count: hover.length,
      examples: distinct(hover.map((h) => clip(h))),
    });
  }

  // Images loaded from another website: written inline, as an HTML img tag
  // (with or without a scheme), or by reference to a link definition.
  const remoteDefinitions = new Map<string, string>();
  for (const l of lines) {
    const m = REMOTE_DEFINITION.exec(l);
    if (m) remoteDefinitions.set(m[1].trim().toLowerCase(), m[2]);
  }
  const images: string[] = [];
  for (const l of lines) {
    for (const m of l.matchAll(/!\[[^\]\n]{0,200}\]\(\s{0,20}<?((?:https?:)?\/\/[^)\s>]{1,500})/g)) images.push(m[1]);
    if (remoteDefinitions.size > 0) {
      for (const m of l.matchAll(/!\[([^\]\n]{0,200})\](?:\[([^\]\n]{0,200})\])?/g)) {
        const target = remoteDefinitions.get((m[2] || m[1]).trim().toLowerCase());
        if (target) images.push(target);
      }
    }
  }
  for (const tag of tags) {
    if (!/^<img\b/i.test(tag)) continue;
    const m = /\bsrc\s{0,20}=[\s"']{0,20}((?:https?:)?\/\/[^"'\s>]{1,500})/i.exec(tag);
    if (m) images.push(m[1]);
  }
  if (images.length > 0) {
    findings.push({
      id: 'remote-image',
      severity: 'warn',
      title: 'Images loaded from another website',
      detail: 'Loading an image tells that website it was viewed, and the address can carry information out.',
      count: images.length,
      examples: distinct(images.map((u) => clip(u))),
    });
  }

  const hosts: string[] = [];
  for (const m of body.matchAll(/https?:\/\/[^\s)<>\]"']+/g)) {
    try { hosts.push(new URL(m[0]).host); } catch { hosts.push(clip(m[0], 60)); }
  }
  if (hosts.length > 0) {
    findings.push({
      id: 'links',
      severity: 'note',
      title: 'Links to other websites',
      detail: 'Check that you recognise each one.',
      count: hosts.length,
      examples: distinct(hosts, 8),
    });
  }

  const directed: string[] = [];
  for (const line of lines) {
    if (AI_DIRECTED.some((re) => re.test(line))) directed.push(clip(line));
  }
  if (directed.length > 0) {
    findings.push({
      id: 'ai-directed',
      severity: 'warn',
      title: 'Wording that tells an AI tool to change how it behaves',
      detail: 'Read these lines carefully. They may be an attempt to steer the AI tools that use this document.',
      count: directed.length,
      examples: distinct(directed),
    });
  }

  return findings;
}

export const hasWarnings = (findings: Finding[]): boolean => findings.some((f) => f.severity === 'warn');

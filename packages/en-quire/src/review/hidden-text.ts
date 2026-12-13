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

  const comments = [
    ...(text.match(/<!--[\s\S]*?(?:-->|$)/g) ?? []),
    // The markdown comment trick: a link definition that points nowhere, such
    // as `[//]: # (text)` or `[comment]: <> (text)`. It displays as nothing.
    ...(text.match(/^[ \t]{0,3}\[[^\]\n]*\]:[ \t]*(?:#|<>)(?:[ \t]+.*)?$/gm) ?? []),
  ];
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

  const tags = text.match(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>\n]*)?\/?>/g) ?? [];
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

  const images = [
    ...[...text.matchAll(/!\[[^\]]*\]\(\s*<?(https?:\/\/[^)\s>]+)/g)].map((m) => m[1]),
    // The same thing written as HTML, including an address with no scheme.
    ...[...text.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']?\s*((?:https?:)?\/\/[^"'\s>]+)/gi)].map((m) => m[1]),
  ];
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
  for (const m of text.matchAll(/https?:\/\/[^\s)<>\]"']+/g)) {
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
  for (const line of text.split('\n')) {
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

// Shared Markdown / terminal text sanitising (0.1.6 report hardening).
//
// Every string that originated outside SuiForge's own constants —
// on-chain field values, coin/object names, abort/error text, author
// titles/summaries, taint kinds, test names — is untrusted when it is
// rendered into a Markdown report a reviewer opens on GitHub /
// HackenProof, or printed to a terminal. These helpers are the ONE
// escaper used by the report, stamp, cross-object timeline and the
// exploit paste-ready formatters, so the surfaces cannot drift apart
// (audit lane 04 M1/M2/M3/M9, L4/L5).
//
// Design: complete but readable. Rendered output shows the original
// text; the escapes are invisible in rendered Markdown. Controls that
// have no rendered form (ANSI escapes, C0/C1, bidi overrides,
// zero-width joiners used for spoofing) are stripped, and any
// truncation / sanitisation that changes a quoted value is disclosed
// with a visible marker instead of happening silently.

/** Strip ANSI escape sequences, C0/C1 controls and bidi/zero-width spoofing chars. */
export function stripUnsafeControls(text: string): string {
  return text
    // ANSI CSI / OSC sequences (terminal spoofing when a report is catted).
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    // Normalise every line-break flavour to \n first.
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, '\n')
    // C0 (except \n, \t), DEL, C1.
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
    // Bidi overrides/isolates + directional marks (visual reordering).
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    // Zero-width space/joiner/non-joiner + BOM (invisible-text spoofing).
    .replace(/[\u200b-\u200d\ufeff]/g, '');
}

/** Cap a string, disclosing the truncation in-band. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… [truncated ${text.length - max} chars]`;
}

function escapeLine(line: string): string {
  let out = line
    // & first, so entities inserted below are ours, and a literal
    // "&Tab;" / "&#35;" in the source renders as text, not a character.
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    // '>' is only structural at line start (blockquote, handled
    // below); escaping it everywhere would mangle '->' arrows.
    // Markdown punctuation: links/images (brackets), emphasis/code/
    // strike/headings/table pipes. Parentheses alone cannot form a
    // link once brackets are escaped, so they stay readable.
    // Backslash first so we never double-escape our own.
    .replace(/([\\`*\[\]#|~])/g, '\\$1')
    // Underscore emphasis cannot form intraword in CommonMark, so
    // identifiers (timestamp_ms) stay readable; escape only runs
    // that touch a word boundary, where _emphasis_ could form.
    .replace(/_+/g, (run, offset, whole) => {
      const before = offset > 0 ? whole[offset - 1] : '';
      const after = whole[offset + run.length] ?? '';
      return /\w/.test(before) && /\w/.test(after)
        ? run
        : run.split('').map(() => '\\_').join('');
    })
    // GFM bare-URL / www autolinks: break the scheme/www with an
    // entity that renders as the original character.
    .replace(/\b([a-zA-Z][a-zA-Z0-9+.-]{1,31}):(\/\/)/g, '$1&#58;$2')
    .replace(/\bwww\./gi, 'www&#46;');
  // Line-leading block constructs (heading/list/blockquote/setext are
  // covered by #/> escapes above; -, +, ordered lists are not).
  out = out.replace(/^(\s*)([-+>])(\s)/, '$1\\$2$3');
  out = out.replace(/^(\s*\d+)([.)])(\s)/, '$1\\$2$3');
  return out;
}

/**
 * Escape a value for inline Markdown prose / headings / list items.
 * Single line (whitespace collapsed), length-capped, no raw HTML,
 * links, images, emphasis or entities survive.
 */
export function escapeMarkdownInline(value: unknown, max = 2000): string {
  const oneLine = stripUnsafeControls(String(value ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  return escapeLine(capText(oneLine, max));
}

/**
 * Escape a value for a Markdown table cell. Line breaks become <br>
 * (ours, inserted after escaping); everything else as inline.
 */
export function escapeMarkdownCell(value: unknown, max = 600): string {
  const clean = capText(stripUnsafeControls(String(value ?? '')), max);
  return clean
    .split('\n')
    .map((line) => escapeLine(line.replace(/\t/g, ' ')))
    .join('<br>');
}

/**
 * Escape author-supplied multi-line text (e.g. a report summary) as
 * plain text: paragraphs are preserved, but every line is escaped so
 * headings, HTML comments, links, images and fake stamp sections in
 * the text render as literal text, never as structure.
 */
export function escapeMarkdownBlock(value: unknown, max = 8000): string {
  const clean = capText(stripUnsafeControls(String(value ?? '')), max);
  return clean
    .split('\n')
    .map((line) => escapeLine(line.replace(/\t/g, ' ')))
    .join('\n');
}

/**
 * Render a value as a Markdown code span without silently mutating it:
 * the fence is longer than any backtick run in the value, pipes are
 * escaped for table cells (renders as |), and if controls/whitespace
 * had to be collapsed or the value truncated, a visible
 * "(sanitized for display)" marker follows the span.
 */
export function markdownCodeSpan(value: unknown, max = 500): string {
  const raw = String(value ?? '');
  const clean = stripUnsafeControls(raw).replace(/\s+/g, ' ').trim();
  const capped = capText(clean, max);
  const sanitized = capped !== raw;
  const longestRun = Math.max(
    0,
    ...[...capped.matchAll(/`+/g)].map((m) => m[0].length),
  );
  const fence = '`'.repeat(longestRun + 1);
  const body = capped.replace(/\|/g, '\\|');
  const pad = body.startsWith('`') || body.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${body}${pad}${fence}${sanitized ? ' (sanitized for display)' : ''}`;
}

/**
 * Fence a block (e.g. the exact rerun command) with a fence longer
 * than any backtick run inside it, so the content is quoted exactly
 * instead of having ``` rewritten. ANSI/control bytes are stripped
 * (they have no place in a quoted command) and truncation, if any,
 * is disclosed after the block.
 */
export function markdownFencedBlock(
  value: unknown,
  lang = '',
  max = 4000,
): string {
  const raw = stripUnsafeControls(String(value ?? ''));
  const capped = capText(raw, max);
  const longestRun = Math.max(
    0,
    ...[...capped.matchAll(/`+/g)].map((m) => m[0].length),
  );
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const safeLang = /^[a-zA-Z0-9+-]*$/.test(lang) ? lang : '';
  return `${fence}${safeLang}\n${capped}\n${fence}`;
}

/**
 * One safe line for terminal / paste-ready plain-text formatters:
 * controls stripped, whitespace collapsed, capped, and Markdown
 * punctuation escaped so pasting the block into a report cannot
 * inject links/images/emphasis either.
 */
export function safeTextLine(value: unknown, max = 1000): string {
  return escapeMarkdownInline(value, max);
}

/** Strip controls + cap each line of already-formatted terminal text. */
export function sanitizeTerminalText(text: string, maxLine = 2000): string {
  return stripUnsafeControls(text)
    .split('\n')
    .map((line) => capText(line, maxLine))
    .join('\n');
}

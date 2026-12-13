// Strict JSON-text gate shared by evidence bundles and run records
// (audit lane 04 M7: the record layer gets the same parser-
// differential protection the bundle layer already had).

/**
 * Strict JSON-text gate, run BEFORE JSON.parse on bundle text.
 * JSON.parse is silently last-wins on duplicate object keys and
 * rounds integer literals beyond Number.MAX_SAFE_INTEGER, so a
 * first-wins or exact-integer reader could see a different bundle
 * than this verifier (parser differential, G7/G9). This scanner
 * walks the text once — strings (with escape decoding, so
 * "net\u0077ork" duplicates "network"), numbers, literals and
 * structure — and throws on:
 *  - duplicate keys within any object (decoded-key comparison);
 *  - number literals whose exact decimal magnitude exceeds
 *    Number.MAX_SAFE_INTEGER (encode exact amounts as strings or
 *    $bigint; a checkpoint/timestamp never comes close);
 *  - anything JSON.parse would reject (grammar, trailing garbage,
 *    BOM, unescaped control characters), so the gate never accepts
 *    text the parser would refuse or vice versa.
 * It builds no values: JSON.parse remains the value semantics.
 */
export function assertStrictJsonText(text: string, what = 'JSON text'): void {
  let i = 0;
  const n = text.length;
  const err = (message: string): never => {
    throw new TypeError(`${what}: ${message} at offset ${i}`);
  };
  const skipWs = (): void => {
    while (
      i < n &&
      (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')
    ) {
      i++;
    }
  };
  const parseString = (decode: boolean): string => {
    // text[i] === '"'
    i++;
    let out = '';
    for (;;) {
      if (i >= n) err('unterminated string');
      const ch = text[i] as string;
      if (ch === '"') {
        i++;
        return out;
      }
      if (ch === '\\') {
        const esc = text[i + 1];
        const simple: Record<string, string> = {
          '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f',
          n: '\n', r: '\r', t: '\t',
        };
        if (esc !== undefined && esc in simple) {
          if (decode) out += simple[esc];
          i += 2;
        } else if (esc === 'u') {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) err('invalid \\u escape in string');
          // Code-unit append, exactly like JSON.parse: surrogate
          // pairs combine, lone surrogates are preserved, so decoded
          // key identity matches the parser's.
          if (decode) out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else {
          err('invalid escape in string');
        }
        continue;
      }
      if ((ch as string).charCodeAt(0) < 0x20) {
        err('unescaped control character in string');
      }
      if (decode) out += ch;
      i++;
    }
  };
  const assertSafeNumber = (token: string): void => {
    const m = /^-?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(
      token,
    );
    if (m === null) {
      err(`invalid number literal ${JSON.stringify(token)}`);
      return;
    }
    const frac = m[2] ?? '';
    const digits = ((m[1] as string) + frac).replace(/^0+/, '');
    if (digits === '') return; // exact zero, any exponent
    let exp = 0;
    if (m[3] !== undefined) {
      // Cap absurd exponents: magnitude only needs its sign/scale.
      exp =
        m[3].replace(/^[+-]/, '').length > 6
          ? (m[3].startsWith('-') ? -1 : 1) * 1_000_000_000
          : parseInt(m[3], 10);
    }
    // Exact value = digits * 10^scale; its integer-part width is
    // digits.length + scale. MAX_SAFE_INTEGER = 9007199254740991
    // (16 digits); anything wider, or 16 digits above it (counting
    // a non-zero fraction), is not exactly representable.
    const scale = exp - frac.length;
    const width = digits.length + scale;
    let unsafe = width > 16;
    if (width === 16) {
      const intPart =
        scale >= 0
          ? digits + '0'.repeat(scale)
          : digits.slice(0, 16);
      const fracNonZero = scale < 0 && /[1-9]/.test(digits.slice(16));
      unsafe =
        intPart > '9007199254740991' ||
        (intPart === '9007199254740991' && fracNonZero);
    }
    if (unsafe) {
      err(
        `unsafe number literal ${token}: magnitude exceeds ` +
          'Number.MAX_SAFE_INTEGER (9007199254740991), so exact-integer ' +
          'readers would see a different value than this verifier — ' +
          'encode exact amounts as decimal strings or $bigint',
      );
    }
  };
  const parseNumber = (): void => {
    const start = i;
    if (text[i] === '-') i++;
    if (text[i] === '0') {
      i++;
    } else if (text[i] !== undefined && text[i] >= '1' && text[i] <= '9') {
      while (i < n && text[i] >= '0' && text[i] <= '9') i++;
    } else {
      err('invalid number literal');
    }
    if (text[i] === '.') {
      i++;
      if (!(text[i] !== undefined && text[i] >= '0' && text[i] <= '9')) {
        err('invalid number literal: digit required after decimal point');
      }
      while (i < n && text[i] >= '0' && text[i] <= '9') i++;
    }
    if (text[i] === 'e' || text[i] === 'E') {
      i++;
      if (text[i] === '+' || text[i] === '-') i++;
      if (!(text[i] !== undefined && text[i] >= '0' && text[i] <= '9')) {
        err('invalid number literal: digit required in exponent');
      }
      while (i < n && text[i] >= '0' && text[i] <= '9') i++;
    }
    assertSafeNumber(text.slice(start, i));
  };
  const parseValue = (path: string): void => {
    skipWs();
    if (i >= n) err('unexpected end of JSON text');
    const ch = text[i] as string;
    if (ch === '{') {
      i++;
      const keys = new Set<string>();
      skipWs();
      if (text[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        skipWs();
        if (text[i] !== '"') err(`expected object key string at ${path}`);
        const key = parseString(true);
        if (keys.has(key)) {
          err(
            `duplicate JSON object key ${JSON.stringify(key)} at ${path} — ` +
              'duplicate keys are rejected: first-wins and last-wins ' +
              'readers would see different documents',
          );
        }
        keys.add(key);
        skipWs();
        if (text[i] !== ':') err(`expected ':' after object key at ${path}`);
        i++;
        parseValue(`${path}.${key}`);
        skipWs();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return;
        }
        err(`expected ',' or '}' at ${path}`);
      }
    }
    if (ch === '[') {
      i++;
      skipWs();
      if (text[i] === ']') {
        i++;
        return;
      }
      for (let index = 0; ; index++) {
        parseValue(`${path}[${index}]`);
        skipWs();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return;
        }
        err(`expected ',' or ']' at ${path}`);
      }
    }
    if (ch === '"') {
      parseString(false);
      return;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      parseNumber();
      return;
    }
    for (const literal of ['true', 'false', 'null'] as const) {
      if (text.startsWith(literal, i)) {
        i += literal.length;
        return;
      }
    }
    err(`unexpected character ${JSON.stringify(ch)}`);
  };
  parseValue('$');
  skipWs();
  if (i !== n) err('trailing characters after the JSON value');
}


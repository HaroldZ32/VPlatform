/**
 * Zero-dependency strict TOML subset parser tailored for `plugin.toml` v1 manifests.
 *
 * Supports:
 * - Comments (`# ...`) outside strings
 * - Tables (`[section]`, `[a.b]`) and array-of-tables (`[[daemons]]`, `[[tools]]`)
 * - Basic strings (`"..."` with standard escapes), literal strings (`'...'`)
 * - Booleans, integers, single- and multi-line arrays (`[...]`), and inline tables (`{ k = v }`)
 */

export type TomlValue =
  | string
  | number
  | boolean
  | TomlValue[]
  | { [key: string]: TomlValue };

export interface TomlObject {
  [key: string]: TomlValue;
}

export class TomlParseError extends Error {
  constructor(
    public readonly line: number,
    message: string,
  ) {
    super(`plugin.toml:${line}: ${message}`);
    this.name = 'TomlParseError';
  }
}

function stripLineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"' && !inSingle) {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && line[j] === '\\'; j -= 1) backslashes += 1;
      if (backslashes % 2 === 0) inDouble = !inDouble;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '#' && !inDouble && !inSingle) {
      return line.slice(0, i);
    }
  }
  return line;
}

function countUnclosedBrackets(src: string): { square: number; curly: number } {
  let inDouble = false;
  let inSingle = false;
  let square = 0;
  let curly = 0;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '"' && !inSingle) {
      let bs = 0;
      for (let j = i - 1; j >= 0 && src[j] === '\\'; j -= 1) bs += 1;
      if (bs % 2 === 0) inDouble = !inDouble;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (!inDouble && !inSingle) {
      if (ch === '[') square += 1;
      else if (ch === ']') square -= 1;
      else if (ch === '{') curly += 1;
      else if (ch === '}') curly -= 1;
    }
  }
  return { square, curly };
}

function splitTopLevel(raw: string, delimiter: string, line: number): string[] {
  const parts: string[] = [];
  let inDouble = false;
  let inSingle = false;
  let square = 0;
  let curly = 0;
  let start = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"' && !inSingle) {
      let bs = 0;
      for (let j = i - 1; j >= 0 && raw[j] === '\\'; j -= 1) bs += 1;
      if (bs % 2 === 0) inDouble = !inDouble;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (!inDouble && !inSingle) {
      if (ch === '[') square += 1;
      else if (ch === ']') square -= 1;
      else if (ch === '{') curly += 1;
      else if (ch === '}') curly -= 1;
      else if (ch === delimiter && square === 0 && curly === 0) {
        parts.push(raw.slice(start, i));
        start = i + 1;
      }
    }
  }

  if (inDouble || inSingle || square !== 0 || curly !== 0) {
    throw new TomlParseError(line, `unterminated string or delimiter in '${raw.trim()}'`);
  }
  parts.push(raw.slice(start));
  return parts;
}

function findTopLevelEquals(raw: string): number {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"' && !inSingle) {
      let bs = 0;
      for (let j = i - 1; j >= 0 && raw[j] === '\\'; j -= 1) bs += 1;
      if (bs % 2 === 0) inDouble = !inDouble;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (!inDouble && !inSingle && ch === '=') {
      return i;
    }
  }
  return -1;
}

function parseBasicString(raw: string, line: number): string {
  let out = '';
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === undefined) {
        throw new TomlParseError(line, 'dangling backslash in basic string');
      }
      i += 1;
      switch (next) {
        case '"':
          out += '"';
          break;
        case '\\':
          out += '\\';
          break;
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'u': {
          const hex = raw.slice(i + 1, i + 5);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) {
            throw new TomlParseError(line, `invalid unicode escape '\\u${hex}'`);
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
          break;
        }
        default:
          throw new TomlParseError(line, `unsupported escape sequence '\\${next}'`);
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function parseKeySegment(seg: string, line: number): string {
  const trimmed = seg.trim();
  if (!trimmed) {
    throw new TomlParseError(line, 'empty TOML key segment');
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return parseBasicString(trimmed, line);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new TomlParseError(line, `invalid bare TOML key '${trimmed}'`);
  }
  return trimmed;
}

function parseKeyPath(raw: string, line: number): string[] {
  return splitTopLevel(raw.trim(), '.', line).map((seg) => parseKeySegment(seg, line));
}

function parseValue(raw: string, line: number): TomlValue {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new TomlParseError(line, 'expected value after "="');
  }
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) {
      throw new TomlParseError(line, `unterminated basic string: ${trimmed}`);
    }
    return parseBasicString(trimmed, line);
  }
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) {
      throw new TomlParseError(line, `unterminated literal string: ${trimmed}`);
    }
    return trimmed.slice(1, -1);
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^[+-]?\d[\d_]*$/.test(trimmed)) {
    const num = Number.parseInt(trimmed.replace(/_/g, ''), 10);
    if (!Number.isSafeInteger(num)) {
      throw new TomlParseError(line, `integer out of safe range: ${trimmed}`);
    }
    return num;
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const items = splitTopLevel(inner, ',', line);
    const out: TomlValue[] = [];
    for (let idx = 0; idx < items.length; idx += 1) {
      const part = (items[idx] ?? '').trim();
      if (!part) {
        if (idx === items.length - 1) continue; // Allow trailing comma
        throw new TomlParseError(line, 'empty array element');
      }
      out.push(parseValue(part, line));
    }
    return out;
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    const obj: TomlObject = {};
    if (!inner) return obj;
    const pairs = splitTopLevel(inner, ',', line);
    for (const pair of pairs) {
      const p = pair.trim();
      if (!p) continue;
      const eq = findTopLevelEquals(p);
      if (eq === -1) {
        throw new TomlParseError(line, `invalid inline table entry '${p}'`);
      }
      const keyPath = parseKeyPath(p.slice(0, eq), line);
      const val = parseValue(p.slice(eq + 1), line);
      assignPath(obj, keyPath, val, line);
    }
    return obj;
  }
  throw new TomlParseError(line, `unsupported TOML value '${trimmed}'`);
}

function isPlainObject(v: unknown): v is TomlObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assignPath(target: TomlObject, keys: string[], value: TomlValue, line: number): void {
  if (keys.length === 0) {
    throw new TomlParseError(line, 'empty TOML key path');
  }
  let cursor = target;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const k = keys[i];
    if (k === undefined) continue;
    const existing = cursor[k];
    if (existing === undefined) {
      const next: TomlObject = {};
      cursor[k] = next;
      cursor = next;
    } else if (isPlainObject(existing)) {
      cursor = existing;
    } else {
      throw new TomlParseError(line, `key '${k}' conflicts with non-table value`);
    }
  }
  const leaf = keys[keys.length - 1];
  if (leaf === undefined) {
    throw new TomlParseError(line, 'empty TOML leaf key');
  }
  if (Object.prototype.hasOwnProperty.call(cursor, leaf)) {
    throw new TomlParseError(line, `duplicate key '${keys.join('.')}'`);
  }
  cursor[leaf] = value;
}

function ensureTable(root: TomlObject, keys: string[], line: number): TomlObject {
  let cursor = root;
  for (const k of keys) {
    const existing = cursor[k];
    if (existing === undefined) {
      const next: TomlObject = {};
      cursor[k] = next;
      cursor = next;
    } else if (isPlainObject(existing)) {
      cursor = existing;
    } else if (Array.isArray(existing) && existing.length > 0) {
      const last = existing[existing.length - 1];
      if (!isPlainObject(last)) {
        throw new TomlParseError(line, `key '${k}' is not a table`);
      }
      cursor = last;
    } else {
      throw new TomlParseError(line, `key '${k}' conflicts with non-table value`);
    }
  }
  return cursor;
}

function appendArrayTable(root: TomlObject, keys: string[], line: number): TomlObject {
  const leaf = keys[keys.length - 1];
  if (leaf === undefined) {
    throw new TomlParseError(line, 'empty array-of-tables key path');
  }
  const parent = keys.length > 1 ? ensureTable(root, keys.slice(0, -1), line) : root;
  const existing = parent[leaf];
  const entry: TomlObject = {};
  if (existing === undefined) {
    parent[leaf] = [entry];
  } else if (Array.isArray(existing)) {
    existing.push(entry);
  } else {
    throw new TomlParseError(line, `array-of-tables '[[${keys.join('.')}]]' conflicts with non-array`);
  }
  return entry;
}

export function parseToml(source: string): TomlObject {
  const root: TomlObject = {};
  let current: TomlObject = root;
  const lines = source.replace(/\r\n/g, '\n').split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const startLine = i + 1;
    const stripped = stripLineComment(lines[i] ?? '').trim();
    if (!stripped) continue;

    if (stripped.startsWith('[[') && stripped.endsWith(']]')) {
      const pathKeys = parseKeyPath(stripped.slice(2, -2), startLine);
      current = appendArrayTable(root, pathKeys, startLine);
      continue;
    }

    if (stripped.startsWith('[') && stripped.endsWith(']')) {
      const pathKeys = parseKeyPath(stripped.slice(1, -1), startLine);
      current = ensureTable(root, pathKeys, startLine);
      continue;
    }

    const eq = findTopLevelEquals(stripped);
    if (eq === -1) {
      throw new TomlParseError(startLine, `expected key = value pair, got '${stripped}'`);
    }

    const keyPath = parseKeyPath(stripped.slice(0, eq), startLine);
    let valBuf = stripped.slice(eq + 1).trim();

    let depth = countUnclosedBrackets(valBuf);
    while (depth.square > 0 || depth.curly > 0) {
      i += 1;
      if (i >= lines.length) {
        throw new TomlParseError(startLine, `unterminated multi-line value for '${keyPath.join('.')}'`);
      }
      const nextPart = stripLineComment(lines[i] ?? '').trim();
      if (nextPart) {
        valBuf += ` ${nextPart}`;
      }
      depth = countUnclosedBrackets(valBuf);
    }
    if (depth.square < 0 || depth.curly < 0) {
      throw new TomlParseError(startLine, `unbalanced closing bracket in '${keyPath.join('.')}'`);
    }

    const value = parseValue(valBuf, startLine);
    assignPath(current, keyPath, value, startLine);
  }

  return root;
}

/**
 * Vela RPC — Dynamic Model Detector (Zero Dependencies)
 * Resolves the real active model dynamically from event payload, local harness
 * config/session files (full-file multiline-aware TOML, JSON, YAML, session-correlated JSONL),
 * and environment variables. Never fabricates a hardcoded static model when none is detected.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatModelName } from './antigravity-telemetry.js';

const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const MAX_JSONL_BYTES = 4 * 1024 * 1024;

/**
 * Reads a config file strictly from byte 0 (never tail-seeks a config file so headers/context are never lost).
 * Returns null if the file exceeds MAX_CONFIG_BYTES.
 */
function readConfigFileFromStart(filePath, maxBytes = MAX_CONFIG_BYTES) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return null;
  }
}

function readJsonlTailSafe(filePath, maxBytes = MAX_JSONL_BYTES) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return { text: null, truncated: false };
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { text: null, truncated: false };
    if (stat.size <= maxBytes) {
      return { text: fs.readFileSync(filePath, 'utf8'), truncated: false };
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
      return { text: buf.subarray(0, bytesRead).toString('utf8'), truncated: true };
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return { text: null, truncated: false };
  }
}

function isUsableModel(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return lower !== 'null' && lower !== 'auto' && lower !== 'none';
}

function extractModelFromJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!data || typeof data !== 'object') return null;
    const candidates = [
      data.active_model,
      data.activeModel,
      data.model,
      data.defaultModel,
      data.default_model,
      data['amp.model'],
      data.model?.name,
      data.model?.id,
      data.model?.default,
      data.agent?.model,
    ];
    for (const c of candidates) {
      if (isUsableModel(c)) return c.trim();
    }
  } catch (_) {}
  return null;
}

function decodeTomlBasicEscape(str, backslashIdx) {
  const next = str[backslashIdx + 1];
  if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(str.slice(backslashIdx + 2, backslashIdx + 6))) {
    return { ch: String.fromCharCode(parseInt(str.slice(backslashIdx + 2, backslashIdx + 6), 16)), advance: 6 };
  }
  if (next === 'U' && /^[0-9a-fA-F]{8}$/.test(str.slice(backslashIdx + 2, backslashIdx + 10))) {
    try {
      return { ch: String.fromCodePoint(parseInt(str.slice(backslashIdx + 2, backslashIdx + 10), 16)), advance: 10 };
    } catch (_) {}
  }
  const simple = { '"': '"', '\\': '\\', n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  if (next && Object.prototype.hasOwnProperty.call(simple, next)) {
    return { ch: simple[next], advance: 2 };
  }
  return { ch: next || '', advance: 2 };
}

function decodeTomlValueString(rawVal) {
  const trimmed = rawVal.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; ) {
      if (inner[i] === '\\') {
        const dec = decodeTomlBasicEscape(inner, i);
        out += dec.ch;
        i += dec.advance;
      } else {
        out += inner[i];
        i += 1;
      }
    }
    return out;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseTomlSectionSegments(rawSection) {
  const segments = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let hasSeg = false;

  for (let i = 0; i < rawSection.length; ) {
    const ch = rawSection[i];
    if (ch === '\\' && inDouble) {
      const dec = decodeTomlBasicEscape(rawSection, i);
      cur += dec.ch;
      hasSeg = true;
      i += dec.advance;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasSeg = true;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasSeg = true;
      i += 1;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ' ' || ch === '\t') {
        i += 1;
        continue;
      }
      if (ch === '.') {
        if (hasSeg || cur.length > 0) segments.push(cur);
        cur = '';
        hasSeg = false;
        i += 1;
        continue;
      }
    }
    cur += ch;
    hasSeg = true;
    i += 1;
  }
  if (hasSeg || cur.length > 0) segments.push(cur);
  return segments;
}

function parseTomlSectionHeader(line) {
  if (!line.startsWith('[') || !line.endsWith(']')) return null;
  const isDouble = line.startsWith('[[') && line.endsWith(']]');
  const inner = isDouble ? line.slice(2, -2) : line.slice(1, -1);
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && inDouble) { escaped = true; continue; }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if ((ch === '[' || ch === ']') && !inSingle && !inDouble) return null;
  }
  if (inSingle || inDouble) return null;
  const segs = parseTomlSectionSegments(inner);
  if (segs.length === 0) return null;
  // Array-of-tables [[...]] must NEVER alias scalar/profile table [...] lookups
  return isDouble ? `array:${JSON.stringify(segs)}` : JSON.stringify(segs);
}

/**
 * Character-level TOML/YAML sanitizer that strips multiline strings ("""...""", '''...'''),
 * comments outside strings, and nested array/inline-table interiors so lines inside ANY string
 * or array (e.g. `prompts = ["""\nmodel="CANARY"\n"""]` or `"prompt=name" = """..."""`)
 * can NEVER be mistaken for top-level TOML assignments or section headers.
 */
function stripTomlMultilineAndComments(raw) {
  let out = '';
  let i = 0;
  let state = 'NORMAL'; // NORMAL | SINGLE | DOUBLE | MULTI_SINGLE | MULTI_DOUBLE | COMMENT
  let braceDepth = 0; // tracks [...] on RHS and {...} inline tables
  let atLineStart = true;
  let inSectionHeader = false;
  let multiBuf = '';

  while (i < raw.length) {
    const ch = raw[i];
    const next3 = raw.slice(i, i + 3);

    if (state === 'COMMENT') {
      if (ch === '\n' || ch === '\r') {
        state = 'NORMAL';
        atLineStart = true;
        inSectionHeader = false;
        out += ch;
      }
      i += 1;
      continue;
    }

    if (state === 'MULTI_DOUBLE') {
      if (ch === '\\') {
        // TOML v1.0 line-ending backslash: zero or more spaces/tabs before newline trims through all whitespace/newlines
        let k = i + 1;
        while (k < raw.length && (raw[k] === ' ' || raw[k] === '\t')) k += 1;
        if (k < raw.length && (raw[k] === '\n' || raw[k] === '\r')) {
          i = k;
          while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\r' || raw[i] === '\n')) {
            i += 1;
          }
          continue;
        }
        const dec = decodeTomlBasicEscape(raw, i);
        if (braceDepth === 0) multiBuf += dec.ch;
        i += dec.advance;
        continue;
      }
      if (next3 === '"""') {
        let qCount = 3;
        while (qCount < 5 && raw[i + qCount] === '"') qCount += 1;
        state = 'NORMAL';
        if (braceDepth === 0) {
          multiBuf += '"'.repeat(qCount - 3);
          out += JSON.stringify(multiBuf);
        }
        multiBuf = '';
        i += qCount;
        continue;
      }
      if (braceDepth === 0) multiBuf += ch;
      i += 1;
      continue;
    }

    if (state === 'MULTI_SINGLE') {
      if (next3 === "'''") {
        let qCount = 3;
        while (qCount < 5 && raw[i + qCount] === "'") qCount += 1;
        state = 'NORMAL';
        if (braceDepth === 0) {
          multiBuf += "'".repeat(qCount - 3);
          out += JSON.stringify(multiBuf);
        }
        multiBuf = '';
        i += qCount;
        continue;
      }
      if (braceDepth === 0) multiBuf += ch;
      i += 1;
      continue;
    }

    if (state === 'DOUBLE') {
      if (ch === '\\') {
        if (braceDepth === 0) out += raw.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '"') {
        state = 'NORMAL';
        if (braceDepth === 0) out += ch;
        i += 1;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        state = 'NORMAL';
        atLineStart = true;
        inSectionHeader = false;
        out += ch;
        i += 1;
        continue;
      }
      if (braceDepth === 0) out += ch;
      i += 1;
      continue;
    }

    if (state === 'SINGLE') {
      if (ch === "'") {
        state = 'NORMAL';
        if (braceDepth === 0) out += ch;
        i += 1;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        state = 'NORMAL';
        atLineStart = true;
        inSectionHeader = false;
        out += ch;
        i += 1;
        continue;
      }
      if (braceDepth === 0) out += ch;
      i += 1;
      continue;
    }

    // NORMAL state
    if (ch === '#') {
      state = 'COMMENT';
      i += 1;
      continue;
    }
    if (!inSectionHeader && next3 === '"""') {
      state = 'MULTI_DOUBLE';
      multiBuf = '';
      i += 3;
      if (raw[i] === '\r' && raw[i + 1] === '\n') i += 2;
      else if (raw[i] === '\n') i += 1;
      continue;
    }
    if (!inSectionHeader && next3 === "'''") {
      state = 'MULTI_SINGLE';
      multiBuf = '';
      i += 3;
      if (raw[i] === '\r' && raw[i + 1] === '\n') i += 2;
      else if (raw[i] === '\n') i += 1;
      continue;
    }
    if (ch === '"') {
      state = 'DOUBLE';
      if (braceDepth === 0) out += ch;
      atLineStart = false;
      i += 1;
      continue;
    }
    if (ch === "'") {
      state = 'SINGLE';
      if (braceDepth === 0) out += ch;
      atLineStart = false;
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      atLineStart = true;
      inSectionHeader = false;
      if (braceDepth === 0) out += ch;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (braceDepth === 0) out += ch;
      i += 1;
      continue;
    }
    if (braceDepth === 0 && atLineStart && ch === '[') {
      inSectionHeader = true;
      atLineStart = false;
      out += ch;
      i += 1;
      continue;
    }
    if (!inSectionHeader && ch === '[' && (!atLineStart || braceDepth > 0)) {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (!inSectionHeader && ch === ']' && braceDepth > 0) {
      braceDepth -= 1;
      i += 1;
      continue;
    }
    if (!inSectionHeader && ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (!inSectionHeader && ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
      i += 1;
      continue;
    }

    atLineStart = false;
    if (braceDepth === 0) out += ch;
    i += 1;
  }

  return out;
}

/**
 * Character-level YAML preprocessor that strips comments, block scalars (including with
 * anchors/tags like `&a !!str |2-`), flow collections (`{...}`, `[...]`), and collapses
 * multiline single/double-quoted strings onto their opening line so inner lines can never
 * masquerade as YAML mapping keys.
 */
function preprocessYaml(raw) {
  let out = '';
  let state = 'NORMAL'; // NORMAL | DOUBLE | SINGLE | COMMENT | BLOCK_SCALAR
  let quoteBuf = '';
  let flowDepth = 0;
  let blockParentIndent = -1;
  let plainParentIndent = -1;
  let curLineIndent = 0;
  let atLineStart = true;
  let expectingNode = true;
  let afterMappingColon = false;

  const BLOCK_SCALAR_HEADER_RE = /^(?:[ \t]*(?:&[^\s,[\]{}]+|!(?:<[^>]*>|[^\s,[\]{}]*)))*[ \t]*[|>](?:[+-]?\d*|\d+[+-]?)[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/;
  const NODE_PROP_RE = /^(?:&[^\s,[\]{}]+|!(?:<[^>]*>|[^\s,[\]{}]*))/;

  for (let i = 0; i < raw.length; ) {
    const ch = raw[i];

    if (state === 'BLOCK_SCALAR') {
      let lineEnd = i;
      while (lineEnd < raw.length && raw[lineEnd] !== '\n' && raw[lineEnd] !== '\r') lineEnd += 1;
      const lineText = raw.slice(i, lineEnd);
      const isBlank = /^[ \t]*$/.test(lineText);
      const indent = lineText.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
      if (isBlank || indent > blockParentIndent) {
        out += '\n';
        i = lineEnd;
        if (raw[i] === '\r' && raw[i + 1] === '\n') i += 2;
        else if (raw[i] === '\n' || raw[i] === '\r') i += 1;
        atLineStart = true;
        curLineIndent = 0;
        continue;
      }
      state = 'NORMAL';
      atLineStart = true;
      curLineIndent = 0;
      expectingNode = true;
      afterMappingColon = false;
      continue;
    }

    if (state === 'NORMAL' && flowDepth === 0 && atLineStart && plainParentIndent >= 0) {
      let lineEnd = i;
      while (lineEnd < raw.length && raw[lineEnd] !== '\n' && raw[lineEnd] !== '\r') lineEnd += 1;
      const lineText = raw.slice(i, lineEnd);
      const isBlank = /^[ \t]*$/.test(lineText);
      const indent = lineText.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
      if (isBlank || indent > plainParentIndent) {
        out += '\n';
        i = lineEnd;
        if (raw[i] === '\r' && raw[i + 1] === '\n') i += 2;
        else if (raw[i] === '\n' || raw[i] === '\r') i += 1;
        atLineStart = true;
        curLineIndent = 0;
        continue;
      }
      plainParentIndent = -1;
    }

    if (state === 'COMMENT') {
      if (ch === '\n' || ch === '\r') {
        state = 'NORMAL';
        atLineStart = true;
        curLineIndent = 0;
        expectingNode = true;
        afterMappingColon = false;
        if (flowDepth === 0) out += ch;
      }
      i += 1;
      continue;
    }

    if (state === 'DOUBLE') {
      if (ch === '\\') {
        const next = raw[i + 1];
        if (next === '\r' && raw[i + 2] === '\n') {
          i += 3;
          continue;
        }
        if (next === '\n' || next === '\r') {
          i += 2;
          continue;
        }
        const dec = decodeTomlBasicEscape(raw, i);
        quoteBuf += dec.ch;
        i += dec.advance;
        continue;
      }
      if (ch === '"') {
        state = 'NORMAL';
        expectingNode = false;
        afterMappingColon = false;
        if (flowDepth === 0) {
          out += JSON.stringify(quoteBuf);
        }
        quoteBuf = '';
        i += 1;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        quoteBuf += ' ';
        if (ch === '\r' && raw[i + 1] === '\n') i += 2;
        else i += 1;
        continue;
      }
      quoteBuf += ch;
      i += 1;
      continue;
    }

    if (state === 'SINGLE') {
      if (ch === "'" && raw[i + 1] === "'") {
        quoteBuf += "'";
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = 'NORMAL';
        expectingNode = false;
        afterMappingColon = false;
        if (flowDepth === 0) {
          out += JSON.stringify(quoteBuf);
        }
        quoteBuf = '';
        i += 1;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        quoteBuf += ' ';
        if (ch === '\r' && raw[i + 1] === '\n') i += 2;
        else i += 1;
        continue;
      }
      quoteBuf += ch;
      i += 1;
      continue;
    }

    // NORMAL state
    if (ch === '\n' || ch === '\r') {
      atLineStart = true;
      curLineIndent = 0;
      expectingNode = true;
      afterMappingColon = false;
      if (flowDepth === 0) out += ch;
      i += 1;
      continue;
    }
    if (atLineStart && (ch === ' ' || ch === '\t')) {
      curLineIndent += ch === '\t' ? 2 : 1;
      if (flowDepth === 0) out += ch;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (flowDepth === 0) out += ch;
      i += 1;
      continue;
    }
    if (ch === '#' && (atLineStart || raw[i - 1] === ' ' || raw[i - 1] === '\t')) {
      state = 'COMMENT';
      i += 1;
      continue;
    }
    if (atLineStart && ch === '-' && (raw[i + 1] === ' ' || raw[i + 1] === '\t' || raw[i + 1] === '\n' || raw[i + 1] === '\r' || i + 1 === raw.length)) {
      if (flowDepth === 0) {
        const rest = raw.slice(i + 1);
        const blockMatch = rest.match(BLOCK_SCALAR_HEADER_RE);
        if (blockMatch) {
          out += '-\n';
          blockParentIndent = curLineIndent;
          state = 'BLOCK_SCALAR';
          i += 1 + blockMatch[0].length;
          atLineStart = true;
          curLineIndent = 0;
          expectingNode = true;
          afterMappingColon = false;
          continue;
        }
        out += ch;
      }
      atLineStart = false;
      expectingNode = true;
      afterMappingColon = flowDepth === 0;
      i += 1;
      continue;
    }
    if (expectingNode && (ch === '&' || ch === '!')) {
      const propMatch = raw.slice(i).match(NODE_PROP_RE);
      if (propMatch) {
        atLineStart = false;
        if (flowDepth === 0) out += propMatch[0];
        i += propMatch[0].length;
        continue;
      }
    }
    if (ch === '"' && expectingNode) {
      atLineStart = false;
      state = 'DOUBLE';
      quoteBuf = '';
      i += 1;
      continue;
    }
    if (ch === "'" && expectingNode) {
      atLineStart = false;
      state = 'SINGLE';
      quoteBuf = '';
      i += 1;
      continue;
    }
    if ((ch === '{' || ch === '[') && expectingNode) {
      atLineStart = false;
      flowDepth += 1;
      expectingNode = true;
      afterMappingColon = false;
      i += 1;
      continue;
    }
    if ((ch === '}' || ch === ']') && flowDepth > 0) {
      flowDepth -= 1;
      expectingNode = false;
      i += 1;
      continue;
    }
    if (flowDepth > 0 && ch === ',') {
      expectingNode = true;
      i += 1;
      continue;
    }
    if (ch === ':' && (raw[i + 1] === ' ' || raw[i + 1] === '\t' || raw[i + 1] === '\n' || raw[i + 1] === '\r' || i + 1 === raw.length || (flowDepth > 0 && (raw[i + 1] === ',' || raw[i + 1] === '}' || raw[i + 1] === ']')))) {
      if (flowDepth === 0) {
        plainParentIndent = -1;
        const rest = raw.slice(i + 1);
        const blockMatch = rest.match(BLOCK_SCALAR_HEADER_RE);
        if (blockMatch) {
          out += ':\n';
          blockParentIndent = curLineIndent;
          state = 'BLOCK_SCALAR';
          i += 1 + blockMatch[0].length;
          atLineStart = true;
          curLineIndent = 0;
          expectingNode = true;
          afterMappingColon = false;
          continue;
        }
        out += ch;
      }
      atLineStart = false;
      expectingNode = true;
      afterMappingColon = flowDepth === 0;
      i += 1;
      continue;
    }

    if (expectingNode && flowDepth === 0) {
      plainParentIndent = curLineIndent;
    }
    atLineStart = false;
    expectingNode = false;
    if (flowDepth === 0) out += ch;
    i += 1;
  }

  return out;
}

/**
 * Full-file, section-aware, character-level multiline-string-aware TOML/YAML model extractor.
 * Preserves exact segment boundaries via JSON array keys (so [profiles."a.b"] != [profiles.a.b]),
 * strips all multiline strings / nested arrays / inline tables / comments / YAML block scalars
 * before parsing, honors active `profile`, and NEVER reads inactive profiles.
 */
export function extractModelFromTomlOrYaml(raw, explicitProfile = null, format = 'auto') {
  if (!raw || typeof raw !== 'string') return null;

  let effectiveFormat = format;
  let preCleanedYaml = null;
  if (effectiveFormat === 'auto') {
    const firstNonEmpty = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#')) || '';
    if (parseTomlSectionHeader(firstNonEmpty) !== null || /^["']?[A-Za-z0-9_.-]+["']?\s*=/.test(firstNonEmpty)) {
      effectiveFormat = 'toml';
    } else if (firstNonEmpty === '---' || /^["']?[A-Za-z0-9_.-]+["']?\s*:(?:\s|$)/.test(firstNonEmpty)) {
      preCleanedYaml = preprocessYaml(raw);
      const hasTopToml = /^[ \t]*\[/m.test(preCleanedYaml) || /^[ \t]*["']?[A-Za-z0-9_.-]+["']?[ \t]*=/m.test(preCleanedYaml);
      effectiveFormat = hasTopToml ? 'auto' : 'yaml';
    } else {
      const looksToml = /^[ \t]*\[/m.test(raw) || /^[ \t]*["']?[A-Za-z0-9_.-]+["']?[ \t]*=/m.test(raw);
      const looksYaml = /^[ \t]*["']?[A-Za-z0-9_.-]+["']?[ \t]*:(?:\s|$)/m.test(raw);
      if (looksYaml && !looksToml) effectiveFormat = 'yaml';
    }
  }

  const ROOT_KEY = '[]';
  const sections = { [ROOT_KEY]: {} };
  let currentSection = ROOT_KEY;
  let isTomlSection = effectiveFormat === 'toml';
  const yamlStack = [];

  const cleaned = effectiveFormat === 'yaml'
    ? (preCleanedYaml ?? preprocessYaml(raw))
    : stripTomlMultilineAndComments(raw);
  const lines = cleaned.split(/\r?\n/);
  for (const rawLine of lines) {
    const indent = rawLine.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (!isTomlSection && yamlStack.length > 0) {
      while (yamlStack.length > 0 && indent <= yamlStack[yamlStack.length - 1].indent) {
        yamlStack.pop();
      }
      if (yamlStack.length > 0 && yamlStack[yamlStack.length - 1].blockScalar) {
        continue;
      }
    }

    if (effectiveFormat !== 'yaml') {
      const parsedHeader = parseTomlSectionHeader(line);
      if (parsedHeader !== null) {
        yamlStack.length = 0;
        isTomlSection = true;
        currentSection = parsedHeader;
        if (!sections[currentSection]) sections[currentSection] = {};
        continue;
      }
    }

    if (!isTomlSection) {
      if (line === '---' || line === '...') {
        yamlStack.length = 0;
        continue;
      }
      if (/^-(?:\s|$)/.test(line)) {
        yamlStack.push({ indent, key: '__seq__', blockScalar: false });
        continue;
      }
      const yamlHeaderMatch = line.match(/^("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_.-]+)\s*:\s*(?:(?:&[^\s,[\]{}]+|!(?:<[^>]*>|[^\s,[\]{}]*))\s*)*([|>](?:[+-]?\d*|\d+[+-]?))?\s*(?:#.*)?$/);
      if (yamlHeaderMatch) {
        const hdrKey = decodeTomlValueString(yamlHeaderMatch[1]);
        yamlStack.push({ indent, key: hdrKey, blockScalar: Boolean(yamlHeaderMatch[2]) });
        continue;
      }
    }

    const kvRegex = effectiveFormat === 'yaml'
      ? /^["']?([A-Za-z0-9_][A-Za-z0-9_.-]*)["']?\s*(:)\s+(?:(?:&[^\s,[\]{}]+|!(?:<[^>]*>|[^\s,[\]{}]*))\s+)*("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_./:-]+)\s*(?:#.*)?$/
      : effectiveFormat === 'toml'
        ? /^((["']?)[A-Za-z0-9_][A-Za-z0-9_.-]*\2)\s*(=)\s*("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_./:-]+)\s*(?:#.*)?$/
        : /^["']?([A-Za-z0-9_][A-Za-z0-9_.-]*)["']?\s*([:=])\s*("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_./:-]+)\s*(?:#.*)?$/;

    const kvMatch = line.match(kvRegex);
    if (kvMatch) {
      const rawKeyToken = kvMatch[1].trim();
      const isQuotedTomlKey = effectiveFormat === 'toml' && (rawKeyToken.startsWith('"') || rawKeyToken.startsWith("'"));
      const key = isQuotedTomlKey ? decodeTomlValueString(rawKeyToken) : rawKeyToken;
      const sep = effectiveFormat === 'toml' ? kvMatch[3] : kvMatch[2];
      const val = decodeTomlValueString(effectiveFormat === 'toml' ? kvMatch[4] : kvMatch[3]);
      let targetSection = currentSection;
      if (sep === ':' && !isTomlSection) {
        if (yamlStack.length > 0) {
          targetSection = JSON.stringify(yamlStack.map((x) => x.key));
        } else if (indent > 0) {
          targetSection = '__indented_orphan__';
        } else {
          targetSection = ROOT_KEY;
        }
        yamlStack.push({ indent, key: '__scalar_cont__', blockScalar: true });
      }
      if (!sections[targetSection]) sections[targetSection] = {};
      // Preserve quoted literal key identity so `"model.name"` never collides with dotted `model.name`
      const storeKey = (isQuotedTomlKey && key.includes('.')) ? `"${key}"` : key;
      sections[targetSection][storeKey] = val;
    }
  }

  const pickModel = (obj, allowDefault = false) => {
    if (!obj) return null;
    const keys = allowDefault
      ? ['active_model', 'default_model', 'model', 'default', 'name', 'id']
      : ['active_model', 'default_model', 'model'];
    for (const k of keys) {
      if (isUsableModel(obj[k])) return obj[k];
    }
    return null;
  };

  const rawProfile = explicitProfile ?? sections[ROOT_KEY].profile ?? sections[ROOT_KEY].active_profile ?? null;
  if (rawProfile !== null && rawProfile !== undefined && String(rawProfile).length > 0) {
    const normProfile = String(rawProfile);
    const profModel =
      pickModel(sections[JSON.stringify(['profiles', normProfile])]) ||
      pickModel(sections[JSON.stringify(['profile', normProfile])]) ||
      pickModel(sections[JSON.stringify([normProfile])]);
    if (profModel) return profModel;
  }

  const rootModel = pickModel(sections[ROOT_KEY]);
  if (rootModel) return rootModel;

  const rootDotted = sections[ROOT_KEY]['model.default']
    || sections[ROOT_KEY]['model.name']
    || sections[ROOT_KEY]['model.id'];
  if (isUsableModel(rootDotted)) return rootDotted;

  return pickModel(sections[JSON.stringify(['default'])]) || pickModel(sections[JSON.stringify(['model'])], true) || null;
}

/**
 * Strictly session-correlated JSONL model extractor.
 * Never guesses from a truncated mixed file when sessionId is omitted.
 */
function extractModelFromJsonlDir(dirPath, sessionId = null) {
  try {
    if (!dirPath || !fs.existsSync(dirPath)) return null;
    const files = fs.readdirSync(dirPath)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => {
        const full = path.join(dirPath, f);
        return { name: f, baseName: f.replace(/\.jsonl$/i, ''), full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);

    if (files.length === 0) return null;

    if (sessionId) {
      const sid = String(sessionId).trim();
      for (const file of files) {
        const exactFileMatch = file.baseName === sid;
        const { text: content, truncated } = readJsonlTailSafe(file.full, MAX_JSONL_BYTES);
        if (!content) continue;

        let lines = content.split(/\r?\n/);
        if (truncated && lines.length > 0) lines = lines.slice(1);

        let lastMatchedModel = null;
        let sawForeignSession = false;
        let lastUnattributedModel = null;

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          let obj;
          try { obj = JSON.parse(line); } catch (_) { continue; }
          if (!obj || typeof obj !== 'object') continue;

          const lineSid = obj.session_id ?? obj.sessionId ?? obj.id ?? null;
          const lineModel = typeof obj.model === 'string'
            ? obj.model
            : (typeof obj.message?.model === 'string' ? obj.message.model : null);

          if (lineSid !== null && String(lineSid).trim() !== '') {
            if (String(lineSid).trim() === sid) {
              if (isUsableModel(lineModel)) lastMatchedModel = lineModel.trim();
            } else {
              sawForeignSession = true;
            }
          } else if (exactFileMatch && !truncated && isUsableModel(lineModel)) {
            lastUnattributedModel = lineModel.trim();
          }
        }

        if (lastMatchedModel) return lastMatchedModel;
        if (exactFileMatch && !truncated && !sawForeignSession && lastUnattributedModel) {
          return lastUnattributedModel;
        }
      }
      return null;
    }

    // No sessionId provided: ONLY safe when there is a single non-truncated file with at most one session and intact final record
    if (files.length === 1) {
      const { text: content, truncated } = readJsonlTailSafe(files[0].full, MAX_JSONL_BYTES);
      if (!content || truncated) return null;
      const seenSids = new Set();
      let lastModel = null;
      const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx];
        try {
          const obj = JSON.parse(line);
          if (!obj || typeof obj !== 'object') {
            if (idx === lines.length - 1) return null;
            continue;
          }
          const lineSid = obj.session_id ?? obj.sessionId ?? obj.id ?? null;
          if (lineSid) seenSids.add(String(lineSid));
          const lineModel = typeof obj.model === 'string' ? obj.model : obj.message?.model;
          if (isUsableModel(lineModel)) lastModel = lineModel.trim();
        } catch (_) {
          // Physically incomplete/corrupted trailing JSONL line without sessionId -> do not trust prior stale records
          if (idx === lines.length - 1) return null;
        }
      }
      if (seenSids.size <= 1) return lastModel;
    }
  } catch (_) {}
  return null;
}

/**
 * Dynamically detects the active model for a given harness ID.
 * Priority: explicit payload.model -> session-correlated JSONL -> active profile/root config -> env vars -> null.
 */
export function detectDynamicModel(harnessId, payload = {}, options = {}) {
  const safePayload = (payload && typeof payload === 'object') ? payload : {};
  const env = options.env || process.env;
  const home = options.homeDir || os.homedir();
  const sessionId = safePayload.sessionId || safePayload.session_id || null;
  const explicitProfile = safePayload.profile || options.profile || env.CODEX_PROFILE || null;

  if (isUsableModel(safePayload.model)) {
    return formatModelName(safePayload.model.trim());
  }

  const id = String(harnessId || '').toLowerCase();
  let rawModel = null;

  if (id === 'codex') {
    rawModel =
      extractModelFromJsonlDir(path.join(home, '.codex', 'sessions'), sessionId) ||
      extractModelFromTomlOrYaml(readConfigFileFromStart(path.join(home, '.codex', 'config.toml')), explicitProfile, 'toml') ||
      env.CODEX_MODEL ||
      env.OPENAI_MODEL ||
      null;
  } else if (id === 'opencode') {
    rawModel =
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.config', 'opencode', 'opencode.json'))) ||
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.opencode', 'config.json'))) ||
      env.OPENCODE_MODEL ||
      null;
  } else if (id === 'openchamber') {
    rawModel =
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.openchamber', 'config.json'))) ||
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.config', 'openchamber', 'config.json'))) ||
      env.OPENCHAMBER_MODEL ||
      null;
  } else if (id === 'hermes') {
    rawModel =
      extractModelFromTomlOrYaml(readConfigFileFromStart(path.join(home, '.hermes', 'config.yaml')), safePayload.profile || options.profile || env.HERMES_PROFILE || null, 'yaml') ||
      env.HERMES_MODEL ||
      null;
  } else if (id === 'kimi-code' || id === 'kimi') {
    rawModel =
      extractModelFromTomlOrYaml(readConfigFileFromStart(path.join(home, '.kimi', 'config.toml')), safePayload.profile || options.profile || env.KIMI_PROFILE || null, 'toml') ||
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.kimi', 'config.json'))) ||
      env.KIMI_MODEL ||
      null;
  } else if (id === 'deepseek') {
    rawModel =
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.deepseek', 'config.json'))) ||
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.config', 'deepseek', 'config.json'))) ||
      env.DEEPSEEK_MODEL ||
      null;
  } else if (id === 'kiro') {
    rawModel =
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.kiro', 'settings', 'cli.json'))) ||
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.kiro', 'config.json'))) ||
      env.KIRO_MODEL ||
      null;
  } else if (id === 'mistral-vibe') {
    rawModel =
      extractModelFromTomlOrYaml(readConfigFileFromStart(path.join(home, '.vibe', 'config.toml')), safePayload.profile || options.profile || env.VIBE_PROFILE || null, 'toml') ||
      env.VIBE_MODEL ||
      env.MISTRAL_MODEL ||
      null;
  } else if (id === 'factory-droid') {
    rawModel =
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.factory', 'settings.json'))) ||
      env.DROID_MODEL ||
      env.FACTORY_MODEL ||
      null;
  } else if (id === 'amp') {
    rawModel =
      extractModelFromJson(readConfigFileFromStart(path.join(home, '.config', 'amp', 'settings.json'))) ||
      env.AMP_MODEL ||
      null;
  }

  return isUsableModel(rawModel) ? formatModelName(rawModel) : null;
}

// Is every line a change made to these files a comment or blank?
//
//   node scripts/comment-only.mjs <base> <head> <file>...
//
// One line per file on stdout, saying what was found, and exit 0 when every
// file changed only in comments and blank lines, 1 when any did not. Anything
// else (git refusing, this file throwing) is an exit that is neither, and the
// caller runs everything.
//
// WHY IT EXISTS. mac-host.yml installs the host for real on a GitHub macOS
// runner, and a macOS runner is the scarce one: #1952 changed one `# renovate:`
// comment line in install/install.sh and waited hours to be given a Mac, to
// prove an installer that could not have behaved differently. Asked for in so
// many words: "skip Mac tests for comment-only changes". The workflow's
// `changes` job asks this file, and the macOS jobs run unless the answer is
// that nothing but comments changed.
//
// WHAT COUNTS. Not "the diff's lines start with #". A file's lines are read in
// order, with the state a real reader of that language would carry from one
// line to the next, and a line counts as a comment only when it starts in
// plain code (not inside a string, a heredoc, a template literal or a
// continued line) and holds nothing but whitespace and comment. Then the
// lines that are NOT comments are compared, before against after, in order and
// byte for byte: equal means the change was only comments. Comparing the code
// rather than the changed lines is what catches `/*` and `*/` added around
// code that did not change, which a line-by-line look at the diff calls two
// comment lines.
//
// EVERY DOUBT IS CODE. A file this does not know the language of (by name, or
// by a sh, bash or node shebang), one added, deleted, renamed (git is asked
// with --no-renames, so a move is both), changed in mode or type, binary, or
// one whose text ends inside a string or a heredoc or uses a construct this
// does not model: each is "code", with the reason, and the Mac runs. The
// rules for each language are beside its reader below.

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** Thrown when a file uses something these readers do not model: the file then counts as code. */
export class Unsure extends Error {}

/**
 * Which reader a file gets, from its name or its first line, or null for none.
 *
 * @param {string} file
 * @param {string} text
 * @returns {'shell' | 'js' | 'yaml' | null}
 */
export function languageOf(file, text) {
  if (/\.ya?ml$/.test(file)) return 'yaml';
  if (/\.sh$/.test(file)) return 'shell';
  if (/\.[cm]?js$/.test(file)) return 'js';
  const first = text.slice(0, text.indexOf('\n') + 1 || undefined);
  const m = /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:\/\S*\/)?(\S+)/.exec(first);
  if (m?.[1] === 'sh' || m?.[1] === 'bash') return 'shell';
  if (m?.[1] === 'node') return 'js';
  return null;
}

// ── shell ────────────────────────────────────────────────────────────────────
//
// A COMMENT IS BASH'S OWN RULE: `#` at the start of a word, outside quotes, to
// the end of the line. A line counts when it starts in plain code and its
// first non-blank character is that `#`, with two exceptions:
//
//   - LINE ONE'S `#!`, the shebang, which chooses the interpreter.
//   - A HEREDOC'S BODY. `<<WORD` (and `<<-`, `<<'WORD'`, `<<"WORD"`,
//     `<<\WORD`) makes every line up to WORD data, and a `#` there is part of
//     what is written somewhere: mac-host.yml's own `node … <<'JS'` and the
//     installer's generated files are made that way. Each opener is read and
//     the lines up to its terminator are code, whatever they start with. A
//     `<<` this cannot read a word after, or a body that never ends, is Unsure.
//
// It also follows quotes ('…', "…", $'…', `…`), $(…), ${…} and $((…)) across
// lines, so a `#` line inside a multi-line `node -e '…'` is data too, and a
// line after one ending in `\` continues a command and is never a comment.
// `<<` inside $((…)) or ((…)) is a shift, not a heredoc.

/**
 * Which lines of a shell script are blank or wholly comment.
 *
 * @param {string[]} lines
 * @returns {boolean[]}
 */
export function shellComments(lines) {
  /** @type {Array<{ k: string, d?: number }>} */
  const stack = [];
  /** @type {Array<{ word: string, strip: boolean }>} */
  const queue = [];
  /** @type {{ word: string, strip: boolean } | null} */
  let heredoc = null;
  let continued = false;
  /** @type {boolean[]} */
  const out = [];
  const isCode = () => { const k = stack.at(-1)?.k; return k === undefined || k === 'cmd' || k === 'paren' || k === 'param' || k === 'bt' || k === 'arith'; };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (heredoc) {
      out.push(false);
      if ((heredoc.strip ? line.replace(/^\t+/, '') : line) === heredoc.word) heredoc = queue.shift() ?? null;
      continue;
    }
    const top = stack.length === 0 && !continued;
    const trimmed = line.trim();
    continued = false;
    if (top && trimmed === '') { out.push(true); continue; }
    if (top && trimmed.startsWith('#') && !(i === 0 && line.startsWith('#!'))) { out.push(true); continue; }
    out.push(false);

    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      const ctx = stack.at(-1);
      if (ctx?.k === 'sq') { if (c === "'") stack.pop(); continue; }
      if (ctx?.k === 'ansi') { if (c === '\\') j++; else if (c === "'") stack.pop(); continue; }
      if (ctx?.k === 'dq') {
        if (c === '\\') j++;
        else if (c === '"') stack.pop();
        else if (c === '`') stack.push({ k: 'bt' });
        else if (c === '$' && line.startsWith('$((', j)) { stack.push({ k: 'arith', d: 0 }); j += 2; }
        else if (c === '$' && line[j + 1] === '(') { stack.push({ k: 'cmd' }); j++; }
        else if (c === '$' && line[j + 1] === '{') { stack.push({ k: 'param' }); j++; }
        continue;
      }
      if (!isCode()) throw new Unsure(`line ${i + 1}: lost track of the quoting`);
      // Code: top level, or inside $(…), (…), ${…}, `…` or $((…)).
      if (c === '\\') { if (j === line.length - 1) continued = true; j++; continue; }
      if (c === "'") { stack.push({ k: line[j - 1] === '$' ? 'ansi' : 'sq' }); continue; }
      if (c === '"') { stack.push({ k: 'dq' }); continue; }
      if (c === '`') { if (ctx?.k === 'bt') stack.pop(); else stack.push({ k: 'bt' }); continue; }
      if (c === '#' && (j === 0 || /[\s;&|()<>]/.test(line[j - 1])) && ctx?.k !== 'param' && ctx?.k !== 'arith') break;
      if (ctx?.k === 'arith') {
        if (c === '(') ctx.d = (ctx.d ?? 0) + 1;
        else if (c === ')') {
          if (ctx.d) ctx.d--;
          else if (line[j + 1] === ')') { stack.pop(); j++; }
          else throw new Unsure(`line ${i + 1}: an arithmetic expression closed by one parenthesis`);
        }
        continue;
      }
      if (c === '$' && line.startsWith('$((', j)) { stack.push({ k: 'arith', d: 0 }); j += 2; continue; }
      if (c === '(' && line[j + 1] === '(' && (j === 0 || /[\s;&|(]/.test(line[j - 1]))) { stack.push({ k: 'arith', d: 0 }); j++; continue; }
      if (c === '$' && line[j + 1] === '(') { stack.push({ k: 'cmd' }); j++; continue; }
      if (c === '$' && line[j + 1] === '{') { stack.push({ k: 'param' }); j++; continue; }
      if (c === '(' && (ctx?.k === 'cmd' || ctx?.k === 'paren')) { stack.push({ k: 'paren' }); continue; }
      if (c === ')' && (ctx?.k === 'cmd' || ctx?.k === 'paren')) { stack.pop(); continue; }
      if (c === '}' && ctx?.k === 'param') { stack.pop(); continue; }
      if (c === '<' && line[j + 1] === '<') {
        if (line[j + 2] === '<') { j += 2; continue; } // a here-string, which is one line
        const m = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()'"`]+))/.exec(line.slice(j));
        if (!m || /^['"`]/.test(line.slice(j + m[0].length))) throw new Unsure(`line ${i + 1}: a << this cannot read a heredoc's word after`);
        queue.push({ word: m[2] ?? m[3] ?? m[4], strip: m[1] === '-' });
        j += m[0].length - 1;
        continue;
      }
    }
    if (queue.length) heredoc = queue.shift() ?? null;
  }
  if (heredoc) throw new Unsure(`a heredoc that never reaches its ${heredoc.word}`);
  if (stack.length) throw new Unsure(`the file ends inside ${stack.at(-1)?.k === 'sq' || stack.at(-1)?.k === 'dq' ? 'a string' : 'an expansion'}`);
  if (continued) throw new Unsure('the file ends on a continued line');
  return out;
}

// ── JavaScript ───────────────────────────────────────────────────────────────
//
// `//` to the end of the line and `/* … */` anywhere, outside strings,
// template literals and regular expressions. A line counts when it starts in
// plain code or inside a block comment and every non-blank character on it is
// comment. A template literal's lines, `${…}` included, are code. Line one's
// `#!` is code. A string or a regular expression that reaches the end of its
// line, or a file that ends inside anything, is Unsure: that is this reader
// having guessed a `/` wrong, and a wrong guess is not a reason to skip.

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/**
 * Which lines of a JavaScript module are blank or wholly comment.
 *
 * @param {string[]} lines
 * @returns {boolean[]}
 */
export function jsComments(lines) {
  /** @type {Array<{ k: string, d?: number }>} */
  const stack = [];
  /** The last thing in code, to tell a division from a regular expression. */
  let last = '';
  /** @type {boolean[]} */
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.startsWith('#!')) { out.push(false); continue; }
    const startOk = stack.length === 0 || (stack.length === 1 && stack[0].k === 'block');
    let sawCode = false;
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      const ctx = stack.at(-1);
      if (ctx?.k === 'block') { if (c === '*' && line[j + 1] === '/') { stack.pop(); j++; } continue; }
      if (ctx?.k === 'sq' || ctx?.k === 'dq') {
        sawCode = true;
        if (c === '\\') j++;
        else if (c === (ctx.k === 'sq' ? "'" : '"')) { stack.pop(); last = 'x'; }
        continue;
      }
      if (ctx?.k === 'tpl') {
        sawCode = true;
        if (c === '\\') j++;
        else if (c === '`') { stack.pop(); last = 'x'; }
        else if (c === '$' && line[j + 1] === '{') { stack.push({ k: 'expr', d: 0 }); last = '{'; j++; }
        continue;
      }
      if (ctx?.k === 'regex' || ctx?.k === 'class') {
        sawCode = true;
        if (c === '\\') j++;
        else if (ctx.k === 'regex' && c === '[') stack.push({ k: 'class' });
        else if (ctx.k === 'class' && c === ']') stack.pop();
        else if (ctx.k === 'regex' && c === '/') { stack.pop(); last = 'x'; }
        continue;
      }
      // Code: top level, or inside a template literal's ${…}.
      if (c === ' ' || c === '\t' || c === '\r') continue;
      if (c === '/' && line[j + 1] === '/') break;
      if (c === '/' && line[j + 1] === '*') { stack.push({ k: 'block' }); j++; continue; }
      sawCode = true;
      if (c === "'") { stack.push({ k: 'sq' }); continue; }
      if (c === '"') { stack.push({ k: 'dq' }); continue; }
      if (c === '`') { stack.push({ k: 'tpl' }); continue; }
      if (c === '/') {
        const regexHere = last === '' || /[(,=:[!&|?{};+\-*%<>~^}]/.test(last) || REGEX_AFTER_WORD.has(last);
        if (regexHere) stack.push({ k: 'regex' });
        last = '/';
        continue;
      }
      if (ctx?.k === 'expr') {
        if (c === '{') ctx.d = (ctx.d ?? 0) + 1;
        else if (c === '}') { if (ctx.d) ctx.d--; else { stack.pop(); continue; } }
      }
      if (/[\w$]/.test(c)) {
        const m = /^[\w$]+/.exec(line.slice(j));
        last = m ? m[0] : c;
        j += (m ? m[0].length : 1) - 1;
        if (/^\d/.test(last)) last = 'x';
        continue;
      }
      last = c;
    }
    const k = stack.at(-1)?.k;
    if (k === 'sq' || k === 'dq') {
      if (!line.endsWith('\\')) throw new Unsure(`line ${i + 1}: a string that does not end on its line`);
    }
    if (k === 'regex' || k === 'class') throw new Unsure(`line ${i + 1}: a / read as a regular expression that does not end on its line`);
    out.push(startOk && !sawCode);
  }
  if (stack.length) throw new Unsure(`the file ends inside ${stack.at(-1)?.k === 'block' ? 'a comment' : 'a string or template'}`);
  return out;
}

// ── YAML, a workflow ─────────────────────────────────────────────────────────
//
// `#` lines outside a block scalar are YAML's comments. A block scalar (`key:
// |` and the like) is its content: a `run:` one is a shell script and gets
// the shell reader above, line for line, so a `#` line in a step is a comment
// unless the script has it in a heredoc or a string; any other block scalar
// (an `if: >-`, a `description: |`) is data, every line of it code. A line
// holding `${{` is code even when it is a comment: GitHub evaluates
// expressions inside a `run:` before the shell sees it, and a bad one in a
// comment fails the workflow. A step that sets a `shell:` other than bash or
// sh, a block scalar with an indentation indicator, or a quoted scalar or
// flow collection that does not close on its own line is Unsure.

/**
 * Which lines of a workflow are blank or wholly comment.
 *
 * @param {string[]} lines
 * @returns {boolean[]}
 */
export function yamlComments(lines) {
  /** @type {boolean[]} */
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (trimmed === '' || trimmed.startsWith('#')) { out.push(!line.includes('${{')); continue; }
    out.push(false);
    const shell = /^(?:-\s+)?shell:\s*(\S+)/.exec(trimmed);
    if (shell && !/^(bash|sh)\b/.test(shell[1])) throw new Unsure(`line ${i + 1}: a step run by ${shell[1]}`);
    const block = /^(?:-\s+)?(?:([\w-]+):\s+)?([|>])([-+0-9]*)\s*(?:#.*)?$/.exec(trimmed);
    if (block && (block[1] !== undefined || trimmed.startsWith('-'))) {
      if (/\d/.test(block[3])) throw new Unsure(`line ${i + 1}: a block scalar with an indentation indicator`);
      // The content: every line after, blank or indented deeper than its
      // first, which sets the indentation.
      let first = i + 1;
      while (first < lines.length && lines[first].trim() === '') first++;
      const at = first < lines.length ? lines[first].length - lines[first].trimStart().length : 0;
      let end = i + 1;
      if (at > indent) {
        while (end < lines.length && (lines[end].trim() === '' || lines[end].length - lines[end].trimStart().length >= at)) end++;
      }
      // Trailing blank lines are YAML's again, not the scalar's.
      while (end > i + 1 && lines[end - 1].trim() === '') end--;
      const body = lines.slice(i + 1, end).map((l) => l.slice(at));
      const flags = block[1] === 'run' && block[2] === '|' ? shellComments(body) : body.map(() => false);
      for (let b = 0; b < body.length; b++) out.push(flags[b] && !body[b].includes('${{'));
      i = end - 1;
      continue;
    }
    // A value that opens a quote or a flow collection and does not close it
    // on this line spans lines, and what is inside it is not a comment.
    const value = /^(?:-\s+)*(?:(?:[\w-]+|'[^']*'|"[^"]*"):(?:\s+|$))?(.*)$/.exec(trimmed)?.[1] ?? '';
    if (/^'/.test(value) && !/^'(?:[^']|'')*'/.test(value)) throw new Unsure(`line ${i + 1}: a quoted scalar that goes on past its line`);
    if (/^"/.test(value) && !/^"(?:[^"\\]|\\.)*"/.test(value)) throw new Unsure(`line ${i + 1}: a quoted scalar that goes on past its line`);
    if (/^[[{]/.test(value) && !/[\]}]\s*(?:#.*)?$/.test(value)) throw new Unsure(`line ${i + 1}: a flow collection that goes on past its line`);
  }
  return out;
}

const READERS = { shell: shellComments, js: jsComments, yaml: yamlComments };

/**
 * A file's lines that are not comments or blank, each with its line number.
 *
 * @param {string} text
 * @param {'shell' | 'js' | 'yaml'} lang
 */
export function codeLines(text, lang) {
  const lines = text.split('\n');
  const comment = READERS[lang](lines);
  return lines.map((t, i) => ({ n: i + 1, t })).filter((_, i) => !comment[i]);
}

/**
 * Did one file change in comments and blank lines alone?
 *
 * @param {string} file
 * @param {string} before
 * @param {string} after
 * @returns {{ code: boolean, why: string }}
 */
export function verdict(file, before, after) {
  if (before.includes('\0') || after.includes('\0')) return { code: true, why: 'binary' };
  const lang = languageOf(file, after);
  if (!lang) return { code: true, why: 'not a language this reads comments in' };
  if (languageOf(file, before) !== lang) return { code: true, why: 'its shebang changed what runs it' };
  let a, b;
  try {
    a = codeLines(before, lang);
    b = codeLines(after, lang);
  } catch (e) {
    if (e instanceof Unsure) return { code: true, why: `treated as code: ${e.message}` };
    throw e;
  }
  for (let k = 0; k < Math.max(a.length, b.length); k++) {
    if (a[k]?.t === b[k]?.t) continue;
    if (!b[k]) return { code: true, why: `code removed (line ${a[k].n} before: ${JSON.stringify(a[k].t.trim())})` };
    return { code: true, why: `code changed (line ${b[k].n}: ${JSON.stringify(b[k].t.trim())})` };
  }
  return { code: false, why: 'every changed line is a comment or blank' };
}

/**
 * Each file's verdict between two commits, from git.
 *
 * @param {string} base
 * @param {string} head
 * @param {string[]} files
 * @param {string} [cwd]
 */
export function verdicts(base, head, files, cwd = process.cwd()) {
  const git = (/** @type {string[]} */ ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // :<old mode> <new mode> <old blob> <new blob> <status>\0<path>\0
  const raw = git('diff', '--no-renames', '--raw', '-z', '--no-abbrev', base, head, '--', ...files).split('\0');
  /** @type {Array<{ file: string, code: boolean, why: string }>} */
  const found = [];
  for (let r = 0; r + 1 < raw.length; r += 2) {
    const [oldMode, newMode, oldBlob, newBlob, status] = raw[r].replace(/^:/, '').split(' ');
    const file = raw[r + 1];
    if (status === 'A') found.push({ file, code: true, why: 'added' });
    else if (status === 'D') found.push({ file, code: true, why: 'deleted' });
    else if (status !== 'M') found.push({ file, code: true, why: `changed in a way git calls ${status}` });
    else if (oldMode !== newMode) found.push({ file, code: true, why: `its mode changed from ${oldMode} to ${newMode}` });
    else if (newMode !== '100644' && newMode !== '100755') found.push({ file, code: true, why: `not a plain file (mode ${newMode})` });
    else found.push({ file, ...verdict(file, git('cat-file', 'blob', oldBlob), git('cat-file', 'blob', newBlob)) });
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, ...files] = process.argv.slice(2);
  if (!base || !head || !files.length) {
    console.error('usage: node scripts/comment-only.mjs <base> <head> <file>...');
    process.exit(2);
  }
  const found = verdicts(base, head, files);
  for (const f of found) console.log(`${f.file}: ${f.why}`);
  process.exit(found.length && found.every((f) => !f.code) ? 0 : 1);
}

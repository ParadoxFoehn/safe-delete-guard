/**
 * safe-delete-guard — 在工具执行前拦下永久删除命令（Host 插件）
 *
 * 2026-12-14 v1.2.11 重构（方案 G1-G7）：
 *   - 放行逻辑按“命令位/执行位置”判断，不再按整串字符串包含
 *   - safe-delete.py 只放行单条 standalone 调用；移除 -WhatIf 豁免
 *   - 包装器展开内层再判；脚本一律读内容扫描；Move/Rename 可证明安全才放行
 *   - 规则表外置到 rules/rules.json（核心默认规则仍随包）
 */
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const SHELL_TOOLS = new Set([
  'pwsh', 'bash', 'shell', 'powershell', 'ops_bash', 'terminal_send', 'terminal',
  'run_shell', 'shell_exec', 'exec',
]);
const CODE_TOOLS = new Set(['run_code', 'cua_run_code', 'node', 'python']);

const RECURSIVE = [
  { re: /\b(rd|rmdir)\s+\/s\b/i, label: 'rd /s（递归删目录）', ruleId: 'R001' },
  { re: /\bdel\b[^\n]*?\s\/s\b/i, label: 'del /s（递归删文件）', ruleId: 'R002' },
  { re: /\bremove-item\b[^\n]*?-recurse/i, label: 'Remove-Item -Recurse', ruleId: 'R003' },
  { re: /\brm\s+-[a-z]*r/i, label: 'rm -r / -rf', ruleId: 'R004' },
  { re: /\bformat\s+[a-z]:/i, label: 'format（格式化磁盘）', ruleId: 'R005' },
  { re: /\bdiskpart\b/i, label: 'diskpart', ruleId: 'R006' },
  { re: /\bclear-recyclebin\b/i, label: 'Clear-RecycleBin', ruleId: 'R007' },
  { re: /\bcipher\s+\/w/i, label: 'cipher /w', ruleId: 'R008' },
  { re: /\bsdelete\b/i, label: 'sdelete', ruleId: 'R009' },
  { re: /\b(shred|mkfs)\b/i, label: 'shred / mkfs', ruleId: 'R010' },
  { re: /\bshutil\.rmtree\b/i, label: 'shutil.rmtree', ruleId: 'R011' },
  { re: /\b(rmSync|rmdirSync|unlinkSync)\b/i, label: 'Node fs.rmSync / rmdirSync', ruleId: 'R012' },
  { re: /\brobocopy\b[^\n]*\/(?:mir|purge)\b/i, label: 'robocopy /MIR 或 /PURGE（镜像会删多余文件）', ruleId: 'R013' },
  { re: /\bfind\b[^\n]*\s-delete\b/i, label: 'find -delete', ruleId: 'R014' },
  { re: /\brsync\b[^\n]*--delete\b/i, label: 'rsync --delete', ruleId: 'R015' },
  { re: /\bdd\b[^\n]*\bof=/i, label: 'dd of=', ruleId: 'R016' },
  { re: /\btruncate\b/i, label: 'truncate', ruleId: 'R017' },
  { re: /\bgit\s+(?:rm|reset\s+--hard)\b/i, label: 'git rm / git reset --hard', ruleId: 'R018' },
  { re: /\bgit\s+checkout\s+--/i, label: 'git checkout --', ruleId: 'R019' },
  { re: /(?:\[(?:System\.)?IO\.(?:Directory|File)\]\s*::\s*Delete\b|\bdeltree\b)/i, label: 'PowerShell .NET Directory/File.Delete 或 deltree', ruleId: 'R020' },
  { re: /(?:^|[;|&\n]\s*)ri\s+\S/i, label: 'ri（Remove-Item 别名）', ruleId: 'R021' },
  { re: /\b(?:clear-content|set-content\b[^\n]*-force)\b/i, label: 'Clear-Content / Set-Content -Force', ruleId: 'W001', severity: 'warn' },
  { re: /\bremove-itemproperty\b/i, label: 'Remove-ItemProperty（仅记日志）', ruleId: 'W002', severity: 'warn' },
  { re: /\bos\.rmdir\s*\(|\bos\.removedirs\s*\(/i, label: 'Python os.rmdir / os.removedirs', ruleId: 'R022' },
  { re: /\bPath\([^)]*\)\.rmdir\s*\(/i, label: 'Python Path.rmdir', ruleId: 'R023' },
  { re: /\b(?:fs\.promises\.rm|fs\.promises\.unlink|fs\.promises\.rmdir|fs\.rmdir|rimraf)\b/i, label: 'Node 异步 fs.rm/unlink/rmdir 或 rimraf', ruleId: 'R024' },
];
const FLAT = [
  { re: /\b(del|erase)\b/i, label: 'del / erase', ruleId: 'F001' },
  { re: /\b(?:rd|rmdir)\s+\S/i, label: 'rd / rmdir', ruleId: 'F007' },
  { re: /\bremove-item\b/i, label: 'Remove-Item', ruleId: 'F002' },
  { re: /\brm\s+/i, label: 'rm', ruleId: 'F003' },
  { re: /\bunlink\s+/i, label: 'unlink', ruleId: 'F004' },
  { re: /\bos\.remove\(|\bos\.unlink\(/i, label: 'Python os.remove / os.unlink', ruleId: 'F005' },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, label: 'git clean -f', ruleId: 'F006' },
];
const MOVE = [
  { re: /\bmove-item\b/i, label: 'Move-Item（移动/改名）', ruleId: 'M001' },
  { re: /\brename-item\b/i, label: 'Rename-Item（改名）', ruleId: 'M002' },
  { re: /\bmv\s+-|\bmv\s+\S+\s+\S+/i, label: 'mv（移动/改名）', ruleId: 'M003' },
  { re: /\brobocopy\b[^\n]*?\/(?:mov|move)\b/i, label: 'robocopy /MOV', ruleId: 'M004' },
];
const FS_WRITE_TOOLS = new Set(['write', 'edit', 'fs_write', 'fs_edit', 'apply_patch']);
const SCRIPT_EXT = /\.(py|ps1|cmd|bat|sh|js|mjs|cjs|vbs|rb|pl)$/i;

function isScriptDropzone(p, extraDirs, workspaceRoot) {
  const norm = String(p).replace(/\//g, '\\').toLowerCase();
  const ws = String(workspaceRoot || 'D:\\Harness工作区').replace(/[\\/]+$/, '').toLowerCase() + '\\';
  if (/\\会话\\[^\\]+\\临时\\/.test(norm)) return true;
  if (norm.startsWith(ws + 'dsh-tools\\')) return true;
  if (norm.startsWith(ws + 'dsh-plugins\\')) return true;
  if (norm.startsWith('.dsh\\skills\\') || norm.includes(ws + '.dsh\\skills\\')) return true;
  return (Array.isArray(extraDirs) ? extraDirs : []).some((d) => norm.startsWith(String(d) + '\\'));
}
const TEMP_LIKE = /^_|\.(log|tmp|bak|old|orig|swp)$|\.bak-/i;
function isTempDropzone(p) {
  const norm = String(p).replace(/\//g, '\\').toLowerCase();
  if (/\\会话\\[^\\]+\\临时\\/.test(norm)) return true;
  if (/\\dsh-tools\\[^\\]+$/.test(norm)) return true;
  return false;
}
const TOOL_SEGMENTS = ['\\dsh-tools\\', '\\dsh-plugins\\', '\\.dsh\\skills\\', '\\.dsh\\workflows\\', '\\.dsh\\plugins\\', '\\.dsh\\bin\\'];
const DEFAULT_REVERSIBLE = 'py.cmd dsh-tools\\safe-delete.py';
const WRAPPER_SCRIPT_TOOLS = new Set(['py.cmd', 'py.ps1', 'py', 'python', 'python.exe']);
const PY_INTERPRETERS = new Set(['py', 'python', 'python.exe']);
const SCRIPT_FILE_EXT = /\.(py|js|mjs|cjs|ps1|cmd|bat|sh)$/i;

// 执行位代码内的直接删除调用（字符串字面量会先剥掉）
const DELETE_IN_SOURCE = [
  { re: /\bos\.(?:remove|unlink|rmdir|removedirs)\s*\(|\bshutil\.rmtree\b|\bPath\([^)]*\)\.(?:unlink|rmdir)\s*\(/i, label: 'Python 直接删文件/目录（os.remove/os.unlink/os.rmdir/shutil.rmtree/Path.unlink/rmdir）', ruleId: 'S001' },
  { re: /\b(rmSync|rmdirSync|unlinkSync)\b|\bfs\.(?:unlink|rm|rmdir|promises\.(?:unlink|rm|rmdir))\s*\(|\.promises\.(?:unlink|rm|rmdir)\s*\(|\brequire\([^)]*\)\s*\.\s*(?:unlink|rm|rmdir)\s*\(|\brimraf\b/i, label: 'Node fs 直接删文件/目录（fs.unlink/rm/rmdir/promises/require/rimraf）', ruleId: 'S002' },
];
const SAFE_HINT_IN_SOURCE = /safe-delete\.py|send2trash|--dry-run|--whatif|回收站/i; // 仅保留导出兼容，不再参与整段豁免

function logBlock(entry) {
  const line = JSON.stringify(entry) + '\n';
  const dirs = [];
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'dsh-safe-delete'));
  dirs.push(path.join(os.tmpdir(), 'dsh-safe-delete'));
  for (const dir of dirs) {
    try { mkdirSync(dir, { recursive: true }); appendFileSync(path.join(dir, 'guard.jsonl'), line, 'utf8'); return; } catch { /* next */ }
  }
}
function makeDeny(reversible) {
  return function deny(hit, command, extra) {
    const shown = command.replace(/\s+/g, ' ').trim().slice(0, 300);
    const lines = [`【删除拦截】这条命令会永久删除文件，而且不进回收站：${hit.label}`, `命令：${shown}`, ''];
    if (extra) lines.push(extra, '');
    lines.push('删除一律走可逆工具，一条命令就够（默认只进隔离区，可 --restore 还原）：', `  ${reversible} "<路径>"`, `  多个目标：${reversible} "<路径1>" "<路径2>"  或  ${reversible} --glob "<模式>"`, `  想先看清单再删：加 --dry-run。真删（不可逆）才用 --purge <id> --yes。`);
    return lines.join('\n');
  };
}

// 数据载荷的旗标（含 -Pattern 等只读匹配参数）
const DATA_FLAGS = new Set([
  '-body', '--body', '--message', '-m', '--comment', '--text', '--desc',
  '--description', '--prompt', '-d', '--data', '--data-binary', '--data-raw',
  '--data-urlencode', '-f', '--field', '-h', '--header', '--title', '--subject',
  '-pattern', '-regex', '-simplematch', '-like', '-note', '--note',
]);
const EXEC_FLAGS = new Set(['-c', '-command', '--command', '-lc', '-c:', '/c', '/k', '-encodedcommand']);
const HERESTRING = /@['"]\r?\n[\s\S]*?\r?\n['"]@/g;
const DATA_SINKS = new Set(['echo', 'write-output', 'write-host', 'write-information', 'write-verbose', 'write-warning', 'print', 'printf', 'logger', 'msg']);

function stripDataPayloads(text) {
  if (!text) return '';
  // 只有不流向下游执行器的 here-string 才剥成数据；`@'...'@ | python -` 必须保留内容
  let src = text.replace(HERESTRING, (m, offset, full) => {
    const rest = full.slice(offset + m.length);
    if (/^\s*\|\s*(?:py(?:\.cmd)?|python(?:\.exe)?|node(?:\.exe)?|pwsh|powershell|cmd(?:\.exe)?|bash|sh|wsl)\b/i.test(rest)) return m;
    return ' ';
  });
  let out = '';
  let i = 0;
  let lastFlag = '';
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let buf = '';
      while (j < src.length) {
        if (src[j] === '\\' && j + 1 < src.length) { buf += src[j] + src[j + 1]; j += 2; continue; }
        if (src[j] === '`' && quote === '"') { buf += src[j + 1] ?? ''; j += 2; continue; }
        if (src[j] === quote) {
          if (quote === "'" && src[j + 1] === "'") { buf += "'"; j += 2; continue; }
          break;
        }
        buf += src[j]; j += 1;
      }
      const isData = (DATA_FLAGS.has(lastFlag) || DATA_SINKS.has(lastFlag)) && !EXEC_FLAGS.has(lastFlag);
      out += isData ? ' [data] ' : (' ' + quote + buf + quote + ' ');
      i = j + 1; lastFlag = ''; continue;
    }
    if (/\s/.test(ch)) { out += ch; i += 1; continue; }
    let k = i; let tok = '';
    while (k < src.length && !/\s/.test(src[k]) && src[k] !== '"' && src[k] !== "'") { tok += src[k]; k += 1; }
    out += tok;
    lastFlag = tok.toLowerCase().replace(/^&\s*/, '');
    i = k;
  }
  return out;
}

function normalizeScriptPath(p) {
  let s = String(p).trim();
  const msys = s.match(/^\/([a-zA-Z])\/(.*)$/);
  if (msys) s = msys[1] + ':/' + msys[2];
  const unc = /^\\\\/.test(s);
  if (!unc) s = s.replace(/\//g, '\\');
  s = s.replace(/\\{2,}/g, '\\');
  if (unc) s = '\\\\' + s.replace(/^\\+/, '');
  return s.toLowerCase();
}
function cdBases(text) {
  const out = [];
  const re = /(?:^|[;&|]\s*)(?:cd|pushd|set-location)\s+(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/gi;
  let m;
  while ((m = re.exec(text))) {
    const p = String(m[1] || m[2] || m[3] || '').trim();
    if (p && !/^(con|prn|aux|nul)$/i.test(p)) out.push(p);
  }
  return out;
}
function resolveScriptPath(tok, workdir, bases) {
  const raw = String(tok).trim();
  const rel = raw.replace(/^\.?[\\/]/, '');
  const out = [];
  if (/^[a-z]:[\\/]/i.test(raw) || /^\\\\/.test(raw)) out.push(normalizeScriptPath(raw));
  else {
    const wd = String(workdir || '').replace(/[\\/]+$/, '');
    if (wd) out.push(normalizeScriptPath(wd + '\\' + rel));
    for (const b of Array.isArray(bases) ? bases : []) {
      const base = String(b || '').replace(/[\\/]+$/, '');
      if (!base) continue;
      if (/^[a-z]:[\\/]/i.test(base) || /^\\\\/.test(base)) out.push(normalizeScriptPath(base + '\\' + rel));
      try { out.push(normalizeScriptPath(path.resolve(base, rel))); } catch { /* ignore */ }
    }
    try { out.push(normalizeScriptPath(path.resolve(raw))); } catch { /* ignore */ }
    if (!/[\\/]/.test(raw)) {
      for (const dir of String(process.env.PATH || '').split(';')) {
        if (!dir.trim()) continue;
        try {
          const cand = normalizeScriptPath(path.join(dir.trim(), raw));
          if (existsSync(cand)) out.push(cand);
        } catch { /* ignore */ }
      }
    }
  }
  return Array.from(new Set(out));
}
function insideAllowed(norms, extraDirs) {
  const list = Array.isArray(norms) ? norms : [norms];
  const dirs = (Array.isArray(extraDirs) ? extraDirs : [])
    .map((d) => String(d || '').replace(/^\\+/, '').replace(/[\\/]+$/, '').toLowerCase())
    .filter(Boolean);
  return list.some((norm) => {
    const n = String(norm || '').replace(/^\\+/, '').toLowerCase();
    const probe = '\\' + n;
    if (TOOL_SEGMENTS.some((s) => probe.includes(s))) return true;
    return dirs.some((d) => n === d || n.startsWith(d + '\\'));
  });
}

// ---- 词法工具 ---------------------------------------------------------------
function tokenize(text) {
  const out = []; let cur = ''; let quote = '';
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) { quote = ''; continue; }
      if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        const nxt = s[i + 1];
        if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') { cur += nxt; i++; continue; }
        cur += ch; continue;
      }
      if (ch === '`' && quote === '"' && i + 1 < s.length) { cur += s[++i]; continue; }
      cur += ch; continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
function splitTopLevel(text) {
  const out = []; let cur = ''; let q = ''; let depth = 0;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { cur += ch; if (ch === q) q = ''; else if (ch === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '(') { depth++; cur += ch; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (depth === 0 && (ch === ';' || ch === '\n' || ch === '|' || ch === '&')) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function hasTopLevelOp(text) {
  let q = ''; let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === q) q = ''; else if (ch === '\\' && q === '"' && i + 1 < text.length) i++; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth > 0) continue;
    if (';|&<>`'.includes(ch)) return true;
    if (ch === '$' && text[i + 1] === '(') return true;
  }
  return false;
}

function stripStringLiterals(code) {
  let out = ''; let i = 0;
  const s = String(code || '');
  while (i < s.length) {
    const ch = s[i];
    if (ch === '#' && s[i + 1] !== '>') { // 注释到行尾（不处理 PowerShell 块注释的极端形态）
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch; let triple = false;
      if (s[i + 1] === q && s[i + 2] === q) { triple = true; i += 3; } else i += 1;
      const prefix = out.slice(-2).toLowerCase();
      const isF = q !== '`' && prefix.endsWith('f') || prefix.endsWith('rf') || prefix.endsWith('fr');
      const keepExpr = (q === '`') || isF || (q === '"' && s.includes('$('));
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) { i += 2; continue; }
        if (triple && s[i] === q && s[i + 1] === q && s[i + 2] === q) { i += 3; break; }
        if (!triple && s[i] === q) { i += 1; break; }
        if (keepExpr && ((q === '`' && s[i] === '$' && s[i + 1] === '{') || (isF && s[i] === '{') || (q === '"' && s[i] === '$' && s[i + 1] === '('))) {
          const start = i + (q === '`' || isF ? 1 : 2); let depth = 1; let j = start;
          while (j < s.length && depth > 0) { if (s[j] === '{' || s[j] === '(') depth++; else if (s[j] === '}' || s[j] === ')') depth--; j++; }
          out += ' ' + stripStringLiterals(s.slice(start, Math.max(start, j - 1))) + ' ';
          i = j; continue;
        }
        i++;
      }
      out += ' ';
      continue;
    }
    out += ch; i++;
  }
  return out;
}
function extractInlineCodes(text) {
  const codes = [];
  const re = /\b(?:py\.cmd|py\.ps1|python(?:\.exe)?|py|node(?:\.exe)?)\b[^\n|;&]{0,120}?\s-(c|e)\s+(?:"([^"]*)"|'([^']*)'|([^\s;|&]+))/gi;
  let m;
  while ((m = re.exec(text))) codes.push({ lang: /node/i.test(m[0]) ? 'node' : 'python', code: m[2] ?? m[3] ?? m[4] ?? '' });
  return codes;
}
function findDynamicExec(code) {
  const dyn = /\b(?:exec|eval|compile|__import__|getattr|importlib|globals|locals|os\.(?:system|popen)|subprocess\.(?:run|call|Popen|check_output|check_call|getoutput))\s*\(/i;
  return dyn.exec(code);
}
function checkExecutedCode(code, label) {
  const stripped = stripStringLiterals(code);
  const hit = DELETE_IN_SOURCE.find((p) => p.re.test(stripped));
  if (hit) return { label: hit.label, reason: hit.label, ruleId: hit.ruleId };
  const dyn = findDynamicExec(stripped);
  if (dyn) return { label: '执行位动态执行原语：' + dyn[0].trim(), reason: '动态执行原语', ruleId: 'S003' };
  return null;
}
function findHereStringExecs(text) {
  const out = []; const re = /@['"]\r?\n[\s\S]*?\r?\n['"]@/g; let m;
  while ((m = re.exec(text))) {
    const rest = text.slice(m.index + m[0].length);
    if (/^\s*\|\s*(?:py|python|node|pwsh|powershell|cmd|bash|sh|wsl)\b/i.test(rest)) out.push(m[0]);
  }
  return out;
}

function hasUnclosedQuote(text) {
  const s = String(text || '');
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q) q = '';
      else if (ch === '\\' && q === '"' && i + 1 < s.length) i++;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
  }
  return !!q;
}
function safeDeleteToolPaths(workspaceRoot) {
  const roots = [workspaceRoot || 'D:\\Harness工作区', process.env.SAFE_DELETE_HOME || '', process.cwd()].filter(Boolean);
  const out = [];
  for (const r of roots) {
    const p = normalizeScriptPath(path.join(String(r), 'dsh-tools', 'safe-delete.py'));
    if (!out.includes(p)) out.push(p);
  }
  return out;
}
function isSafeDeleteToolPath(p, workspaceRoot) {
  return safeDeleteToolPaths(workspaceRoot).includes(normalizeScriptPath(p));
}
function standaloneSafeDelete(text, workdir, workspaceRoot) {
  const s = String(text || '').trim();
  if (s.includes('&&') || s.includes('||')) return null;
  if (hasUnclosedQuote(s)) return null;
  const segs = splitTopLevel(s);
  if (segs.length === 0 || segs.length > 2) return null;
  let final = segs[segs.length - 1];
  if (segs.length === 2 && !/^(?:cd|set-location|pushd)\b/i.test(segs[0])) return null;
  if (hasTopLevelOp(final)) return null;
  if (segs.length === 2 && hasTopLevelOp(segs[0])) return null;
  const toks = tokenize(final);
  if (toks.length < 2) return null;
  const base = (p) => String(p).replace(/\\/g, '/').split('/').pop().toLowerCase();
  let scriptTok = '';
  if (base(toks[0]) === 'safe-delete.py') scriptTok = toks[0];
  else if (WRAPPER_SCRIPT_TOOLS.has(base(toks[0]))) {
    for (let i = 1; i < toks.length; i++) { if (/\.py$/i.test(toks[i])) { scriptTok = toks[i]; break; } if (!toks[i].startsWith('-')) break; }
  }
  if (!scriptTok) return null;
  const cands = resolveScriptPath(scriptTok, workdir, segs.length === 2 ? cdBases(segs[0]) : []);
  if (!cands.some((c) => isSafeDeleteToolPath(c, workspaceRoot))) return null;
  return { toks };
}
function isStandaloneSafeDelete(text, workdir, workspaceRoot) {
  return !!standaloneSafeDelete(text, workdir, workspaceRoot);
}
const SAFE_DELETE_VALUE_FLAGS = new Set(['--note', '--allow', '--trash-dir', '--session', '--turn', '--max-files', '--max-bytes', '--retention-days', '--restore']);
function safeDeleteDanger(tokens) {
  const lower = tokens.map((t) => String(t).toLowerCase());
  for (let i = 0; i < lower.length; i++) {
    const t = lower[i];
    if (t === '--purge' || t.startsWith('--purge=') || t === '--purge-older-than' || t.startsWith('--purge-older-than=')) {
      return { label: 'safe-delete.py 永久删除（--purge）需人工执行', ruleId: 'P004' };
    }
    if (t === '--allow-outside' || t.startsWith('--allow-outside=')) {
      return { label: 'safe-delete.py 越界参数（--allow-outside）需人工执行', ruleId: 'P005' };
    }
    if (SAFE_DELETE_VALUE_FLAGS.has(t)) i++;
  }
  return null;
}
function safeDeleteUnsafeHit(text, workdir, workspaceRoot) {
  const standalone = standaloneSafeDelete(text, workdir, workspaceRoot);
  if (standalone) return safeDeleteDanger(standalone.toks);
  for (const seg of splitTopLevel(text)) {
    const toks = tokenize(seg);
    for (let i = 0; i < toks.length; i++) {
      if (String(toks[i]).replace(/\\/g, '/').split('/').pop().toLowerCase() !== 'safe-delete.py') continue;
      const d = safeDeleteDanger(toks.slice(i + 1));
      if (d) return d;
    }
  }
  return null;
}
function unsafeGitRestore(text) {
  const re = /\bgit\s+restore\b[^\n;|&]*/gi;
  let m;
  while ((m = re.exec(text))) {
    const seg = m[0];
    const staged = /(?:^|\s)(?:--staged|-S)(?=\s|$)/.test(seg);
    const worktree = /(?:^|\s)(?:--worktree|-W)(?=\s|$)/.test(seg);
    if (!staged || worktree) return true;
  }
  return false;
}
function realPathLoose(p) {
  try { return normalizeScriptPath(realpathSync(p)); } catch { try { return normalizeScriptPath(path.resolve(p)); } catch { return normalizeScriptPath(p); } }
}
function pathIsReparse(p) {
  try { const st = lstatSync(p); return st.isSymbolicLink(); } catch { return false; }
}
function isProtectedPath(p) {
  const n = '\\' + normalizeScriptPath(p).replace(/^\\+/, '');
  return /\\(?:windows|program files|program files \(x86\)|programdata|system volume information|recovery|boot|\$recycle\.bin|perflogs)\\/i.test(n)
    || /\\\.dsh\\(?:rules|storages)\\/i.test(n)
    || /\\dsh-plugins\\safe-delete-guard\\/i.test(n)
    || /\\dsh-tools\\/i.test(n)
    || /\\(?:文档|知识库|memory|_回收站)(?:\\|$)/i.test(n)
    || /\\dsh-tools\\safe-delete\.py$/i.test(n);
}
function allowedMoveRoots(workspaceRoot, extraDirs) {
  return [workspaceRoot, os.tmpdir(), process.env.TEMP || ''].filter(Boolean).map((x) => normalizeScriptPath(x).replace(/[\\/]+$/, '')).concat((extraDirs || []).map((x) => normalizeScriptPath(x).replace(/[\\/]+$/, '')));
}
function isSafeMove(segment, workdir, extraDirs, workspaceRoot) {
  const toks = tokenize(segment);
  if (!toks.length) return { ok: false, label: 'Move/Rename' };
  const head = toks[0].toLowerCase();
  const isMove = head === 'move-item'; const isRename = head === 'rename-item';
  if (!isMove && !isRename) return { ok: false, label: 'Move/Rename' };
  const lower = toks.map((t) => t.toLowerCase());
  if (lower.some((t) => t === '-force' || t === '-recurse' || t.includes('*') || t.includes('?') || t.includes('$'))) {
    return { ok: false, label: isMove ? 'Move-Item（含 -Force/-Recurse/通配/变量）' : 'Rename-Item（含通配/变量）' };
  }
  let src = ''; let dst = '';
  const vals = [];
  for (let i = 1; i < toks.length; i++) {
    const t = lower[i];
    if (t === '-path' || t === '-literalpath') { src = toks[++i] || ''; continue; }
    if (t === '-destination' || t === '-newname') { dst = toks[++i] || ''; continue; }
    if (!t.startsWith('-')) vals.push(toks[i]);
  }
  if (!src && vals.length) src = vals.shift();
  if (!dst && vals.length) dst = vals.shift();
  if (!src || !dst || vals.length) return { ok: false, label: 'Move/Rename（参数不是简单静态路径）' };
  if (isRename && /[\\/]/.test(dst)) return { ok: false, label: 'Rename-Item（NewName 含路径分隔符）' };
  const bases = cdBases(segment);
  const srcCands = resolveScriptPath(src, workdir, bases);
  const srcNorm = srcCands.find((c) => { try { return existsSync(c); } catch { return false; } }) || srcCands[0] || '';
  let dstRaw = dst;
  if (isRename) dstRaw = path.join(path.dirname(srcNorm), dst);
  const dstCands = resolveScriptPath(dstRaw, workdir, bases);
  const dstNorm = dstCands[0] || '';
  if (!srcNorm || !dstNorm) return { ok: false, label: 'Move/Rename（无法解析目标）' };
  if (pathIsReparse(srcNorm) || existsSync(dstNorm)) return { ok: false, label: 'Move/Rename（源是链接或目标已存在）' };
  if (isProtectedPath(srcNorm) || isProtectedPath(dstNorm)) return { ok: false, label: 'Move/Rename（触碰受保护路径）' };
  const roots = allowedMoveRoots(workspaceRoot, extraDirs);
  const within = (p) => roots.some((r) => { const n = normalizeScriptPath(p); return n === r || n.startsWith(r + '\\'); });
  if (!within(srcNorm) || !within(dstNorm)) return { ok: false, label: 'Move/Rename（不在允许根）' };
  const srcParent = normalizeScriptPath(path.dirname(srcNorm));
  const dstParent = normalizeScriptPath(path.dirname(dstNorm));
  let srcReal = srcParent, dstReal = dstParent;
  try { srcReal = realPathLoose(path.dirname(srcNorm)); } catch { /* keep lexical */ }
  try { dstReal = realPathLoose(path.dirname(dstNorm)); } catch { /* keep lexical */ }
  if (srcReal !== srcParent || dstReal !== dstParent) return { ok: false, label: 'Move/Rename（路径重解析）' };
  return { ok: true };
}

function writeToolTarget(exec) {
  const a = exec.arguments || {};
  return String(a.file_path || a.path || '');
}
function loadTrustedScripts() {
  try {
    const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh');
    const p = path.join(home, 'safe-delete.json');
    if (!existsSync(p)) return new Set();
    const cfg = JSON.parse(readFileSync(p, 'utf8'));
    const arr = Array.isArray(cfg.trustedScripts) ? cfg.trustedScripts : [];
    return new Set(arr.map((x) => realPathLoose(String(x))));
  } catch { return new Set(); }
}
function isTrustedScript(p, trusted = loadTrustedScripts(), workspaceRoot) {
  if (isSafeDeleteToolPath(p, workspaceRoot)) return true;
  const norm = normalizeScriptPath(p);
  return trusted.has(realPathLoose(p)) || trusted.has(norm);
}
function decodeScriptBuffer(buf) {
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xFE && buf[3] === 0xFF) {
    throw new Error('UTF-32BE');
  }
  if (buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xFE && buf[2] === 0x00 && buf[3] === 0x00) {
    throw new Error('UTF-32LE');
  }
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return buf.toString('utf16le', 2);
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    const n = buf.length - ((buf.length - 2) % 2);
    const sw = Buffer.from(buf.subarray(2, n));
    for (let i = 0; i + 1 < sw.length; i += 2) { const t = sw[i]; sw[i] = sw[i + 1]; sw[i + 1] = t; }
    return sw.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.toString('utf8', 3);
  if (buf.length >= 4) {
    const n = Math.min(buf.length, 8192);
    let even = 0; let odd = 0;
    for (let i = 0; i < n; i++) { if (buf[i] === 0) { if (i % 2 === 0) even++; else odd++; } }
    if (odd > n * 0.2 && odd > even * 4) return buf.toString('utf16le');
    if (even > n * 0.2 && even > odd * 4) {
      const m = buf.length - (buf.length % 2);
      const sw = Buffer.from(buf.subarray(0, m));
      for (let i = 0; i + 1 < sw.length; i += 2) { const t = sw[i]; sw[i] = sw[i + 1]; sw[i + 1] = t; }
      return sw.toString('utf16le');
    }
  }
  return buf.toString('utf8');
}
function scanScriptFile(cand, trusted, workspaceRoot) {
  let found = '';
  for (const c of cand) { try { if (statSync(c).isFile()) { found = c; break; } } catch { /* try */ } }
  if (!found) return { reason: '脚本不存在或读不到，无法确认内容' };
  if (isTrustedScript(found, trusted, workspaceRoot)) return null;
  let st;
  try { st = statSync(found); } catch { return { reason: '脚本 stat 失败' }; }
  if (st.size > 2 * 1024 * 1024) return { reason: '脚本太大，执行前读不全' };
  let src = '';
  try {
    const buf = readFileSync(found);
    src = decodeScriptBuffer(buf);
  } catch (e) {
    return { reason: '脚本读不到或编码无法扫描（' + String(e && e.message || e) + '）' };
  }
  const stripped = stripStringLiterals(src);
  const hit = DELETE_IN_SOURCE.find((p) => p.re.test(stripped));
  if (hit) return { reason: hit.label, ruleId: hit.ruleId };
  const execPrim = findDynamicExec(stripped);
  if (execPrim) return { reason: '脚本内动态执行原语：' + execPrim[0].trim(), ruleId: 'S003' };
  // 脚本里常见的 shell/cmd/PowerShell 删除动词也按内容规则拦（脚本只是文本，不会执行这些词）
  const shellRules = RECURSIVE.concat(FLAT, MOVE).filter((r) => !r.severity || r.severity !== 'warn');
  const sh = shellRules.find((r) => r.re.test(stripped));
  if (sh) return { reason: sh.label, ruleId: sh.ruleId };
  return null;
}
function scanScriptRefs(text, workdir, extraDirs, ctx) {
  const trusted = ctx.trusted || loadTrustedScripts();
  const bases = cdBases(text);
  for (const seg of splitTopLevel(text)) {
    const toks = tokenize(seg);
    for (let i = 0; i < toks.length; i++) {
      const raw = toks[i]; const base = raw.toLowerCase().replace(/^.*[\\/]/, ''); const prev = i > 0 ? toks[i - 1].toLowerCase().replace(/^.*[\\/]/, '') : '';
      if (!SCRIPT_FILE_EXT.test(base) && !(i === 0 && /\.(?:cmd|bat|ps1|sh)$/i.test(base))) continue;
      const isCmdPos = i === 0 || ['start', 'start-process', 'call', '-file', '-filepath', '-f', '.'].includes(prev) || WRAPPER_SCRIPT_TOOLS.has(prev) || PY_INTERPRETERS.has(prev) || prev === 'node' || prev === 'node.exe' || prev === 'bash' || prev === 'sh' || prev === 'pwsh' || prev === 'powershell';
      if (!isCmdPos) continue;
      if (base === 'safe-delete.py') continue;
      const cands = resolveScriptPath(raw, workdir, bases);
      const v = scanScriptFile(cands, trusted, ctx.workspaceRoot);
      if (v) return { script: raw, reason: v.reason, ruleId: v.ruleId };
    }
  }
  return null;
}
function wrappedScriptViolation(text, workdir, extraDirs, trusted = new Set(), workspaceRoot) {
  const v = scanScriptRefs(text, workdir, extraDirs, { trusted, workspaceRoot });
  return v ? { script: v.script, reason: v.reason, ruleId: v.ruleId } : null;
}
function scriptViolation(text, workdir, extraDirs, workspaceRoot) {
  const v = scanScriptRefs(text, workdir, extraDirs, { trusted: loadTrustedScripts(), workspaceRoot });
  return v ? v.script : null;
}

// ---- 包装器展开 -------------------------------------------------------------
function extractWrappers(segment) {
  const toks = tokenize(segment);
  if (!toks.length) return [];
  const bases = toks.map((t) => {
    const l = t.toLowerCase();
    if (/^\/[a-z]$/.test(l) || l.startsWith('/?')) return l; // /c、/k 这类开关不能被当路径剥掉
    return l.replace(/^.*[\\/]/, '');
  });
  const out = [];
  const take = (start) => { const s = toks.slice(start).join(' '); return s.trim(); };
  if (bases[0] === 'cmd' || bases[0] === 'cmd.exe') {
    const idx = bases.findIndex((b, i) => b === '/c' || b === '/k');
    if (idx >= 0) {
      let inner = toks.slice(idx + 1).join(' ').replace(/\^([&|<>^])/g, '$1').replace(/^\s*"(.*)"\s*$/s, '$1');
      out.push({ kind: 'cmd', label: 'cmd /c 或 /k', inner });
    } else out.push({ kind: 'cmd', label: 'cmd（缺少 /c 或 /k）', inner: '' });
  }
  if (bases[0] === 'powershell' || bases[0] === 'powershell.exe' || bases[0] === 'pwsh' || bases[0] === 'pwsh.exe') {
    const eidx = bases.findIndex((b) => b === '-encodedcommand' || b === '-enc');
    const cidx = bases.findIndex((b) => b === '-command' || b === '-c' || b === '-cmd');
    if (eidx >= 0) {
      try { const dec = Buffer.from(toks[eidx + 1] || '', 'base64').toString('utf16le'); out.push({ kind: 'powershell', label: 'powershell -EncodedCommand', inner: dec }); }
      catch { out.push({ kind: 'powershell', label: 'powershell -EncodedCommand 解码失败', inner: '', parseFailed: true }); }
    } else if (cidx >= 0) out.push({ kind: 'powershell', label: 'powershell -Command', inner: take(cidx + 1) });
  }
  if (['bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe'].includes(bases[0])) {
    const idx = bases.findIndex((b) => b === '-c');
    if (idx >= 0) out.push({ kind: 'bash', label: bases[0] + ' -c', inner: toks[idx + 1] || take(idx + 2) });
  }
  // git bash -c "..." / bash.exe -c 路径内形态
  const gi = (bases[0] === 'git' && bases[1] === 'bash') ? 1 : -1;
  if (gi >= 0) { const bi = bases.findIndex((b) => b === 'bash' || b === 'bash.exe' || b === 'sh'); if (bi >= 0) { const ci = bases.findIndex((b) => b === '-c'); if (ci >= 0) out.push({ kind: 'bash', label: 'git bash -c', inner: toks[ci + 1] || take(ci + 2) }); } }
  if (bases[0] === 'wsl' || bases[0] === 'wsl.exe') {
    let i = 1;
    while (i < toks.length) {
      const b = bases[i];
      if (['-d', '--distribution', '-u', '--user', '--cd', '--shell-type'].includes(b)) { i += 2; continue; }
      if (b === '-e' || b === '--exec' || b === '--') { i += 1; break; }
      if (b.startsWith('-')) { i += 1; continue; }
      break;
    }
    out.push({ kind: 'wsl', label: 'wsl 执行位', inner: take(i) });
  }
  return out;
}

// ---- 主分析函数 -------------------------------------------------------------
function analyzeCommand(command, options) {
  const { workdir, extraDirs, workspaceRoot, depth = 0, blockInline = true, scanWrapped = true, trusted = loadTrustedScripts(), blockFlat = true, reversible = DEFAULT_REVERSIBLE, code = '' } = options;
  if (depth > 2) return { deny: true, label: '包装器嵌套超过 2 层', ruleId: 'P001' };
  if (typeof code === 'string' && code.trim()) {
    const payload = checkExecutedCode(code, 'code');
    if (payload) return { deny: true, ...payload };
  }
  if (/\bsafe-delete\.py\b/i.test(command) && hasUnclosedQuote(command)) return { deny: true, label: 'safe-delete.py 命令引号不闭合', ruleId: 'P003' };
  const cmdOnly = stripDataPayloads(command);
  const sdDanger = safeDeleteUnsafeHit(cmdOnly, workdir, workspaceRoot);
  if (sdDanger) return { deny: true, ...sdDanger };
  if (isStandaloneSafeDelete(command, workdir, workspaceRoot)) return null;
  // here-string 流向下游执行器：把内容当执行代码
  for (const hs of findHereStringExecs(command)) {
    const body = hs.replace(/^@['"]\r?\n/, '').replace(/\r?\n['"]@$/, '');
    const v = checkExecutedCode(body, 'here-string');
    if (v) return { deny: true, ...v };
  }
  // 执行代码（内联 -c/-e）
  if (blockInline) {
    for (const x of extractInlineCodes(cmdOnly)) {
      const v = checkExecutedCode(x.code, x.lang);
      if (v) return { deny: true, ...v };
    }
  }
  // 包装器递归
  let residual = cmdOnly;
  const wrappers = splitTopLevel(cmdOnly).flatMap((seg) => extractWrappers(seg).map((w) => ({ ...w, segment: seg })));
  if (wrappers.length) {
    for (const w of wrappers) {
      residual = residual.replace(w.segment, ' ');
      if (w.parseFailed || !w.inner) return { deny: true, label: w.label + '解析失败', ruleId: 'P002', extra: '包装器写清楚要执行的命令，或直接写命令。' };
      const inner = analyzeCommand(w.inner, { ...options, depth: depth + 1, code: '' });
      if (inner) return inner;
    }
  }
  if (residual.trim() || wrappers.length === 0) {
    if (scanWrapped) {
      const sv = scanScriptRefs(residual || cmdOnly, workdir, extraDirs, { trusted, workspaceRoot });
      if (sv) return { deny: true, label: '脚本内容命中删除规则：' + (sv.script || ''), reason: sv.reason, ruleId: sv.ruleId || 'S000', extra: '脚本内容命中「' + sv.reason + '」。先 read 它；要删就走可逆工具，或把它列进 safe-delete.json 的 trustedScripts。' };
    }
  }
  // Move / Rename
  for (const seg of splitTopLevel(cmdOnly)) {
    if (/\b(?:move-item|rename-item)\b/i.test(seg)) {
      const mv = isSafeMove(seg, workdir, extraDirs, workspaceRoot);
      if (!mv.ok) return { deny: true, label: mv.label || 'Move/Rename 未通过静态安全检查', ruleId: 'M000', extra: '只放行同允许根、目标不存在、无 -Force/-Recurse、静态路径的 Move-Item/Rename-Item；改名/移动不能当删除用。' };
      residual = residual.replace(seg, ' ');
    } else if (/\b(?:mv\s|robocopy\b[^\n]*\/(?:mov|move))\b/i.test(seg)) {
      return { deny: true, label: 'mv / robocopy /MOV 一律拦', ruleId: 'M004', extra: '改名/移动只允许静态可证明安全的 Move-Item/Rename-Item；其余用 safe-delete。' };
    }
  }
  const text = (residual || cmdOnly).replace(/\s+/g, ' ');
  const isShell = options.toolName && (SHELL_TOOLS.has(options.toolName) || /(shell|bash|zsh|terminal|cmd|exec)/i.test(options.toolName));
  const list = isShell ? RECURSIVE.concat(blockFlat ? FLAT : []) : RECURSIVE;
  const all = list.concat(extraRulesLoaded());
  if (unsafeGitRestore(text)) return { deny: true, label: 'git restore（会覆盖工作区文件）', ruleId: 'R019' };
  // warn 级规则先记录后继续
  const warns = all.filter((r) => r.severity === 'warn').filter((r) => r.re.test(text));
  const hits = all.filter((r) => !r.severity || r.severity !== 'warn').filter((r) => r.re.test(text));
  if (hits.length) { const h = hits[0]; return { deny: true, label: h.label, ruleId: h.ruleId || h.label }; }
  if (warns.length) return { warn: true, label: warns[0].label, ruleId: warns[0].ruleId || warns[0].label, severity: 'warn' };
  return null;
}
let EXTRA_RULES = null;
function extraRulesLoaded() {
  if (EXTRA_RULES) return EXTRA_RULES;
  EXTRA_RULES = [];
  try {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rules');
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        let arr;
        try { arr = JSON.parse(readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
        if (!Array.isArray(arr)) continue;
        for (const r of arr) {
          if (!r || typeof r.pattern !== 'string' || !r.pattern) continue;
          try {
            const flags = String(r.flags || 'i').replace(/[gy]/g, '');
            EXTRA_RULES.push({ re: new RegExp(r.pattern, flags), label: r.label || r.ruleId || r.pattern, ruleId: r.ruleId || 'X000', severity: r.severity || 'block' });
          } catch { /* 单条坏规则跳过，不影响内置规则 */ }
        }
      }
    }
  } catch { /* 规则目录不可读不影响内置规则 */ }
  return EXTRA_RULES;
}

export const name = 'safe-delete-guard';
export const inject = ['tools', 'webServer'];

export function apply(ctx, config = {}) {
  try { installRoutes(ctx); } catch (e) { console.error('[safe-delete-guard] routes:', e); }
  const reversible = typeof config.reversibleCommand === 'string' && config.reversibleCommand.trim() ? config.reversibleCommand.trim() : DEFAULT_REVERSIBLE;
  const extraDirs = Array.isArray(config.allowScriptDirs) ? config.allowScriptDirs.filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim().toLowerCase().replace(/[\\/]+$/, '')) : [];
  const blockFlat = config.blockFlatDeletes !== false;
  const workspaceRoot = typeof config.workspaceRoot === 'string' && config.workspaceRoot.trim() ? config.workspaceRoot.trim() : 'D:\\Harness工作区';
  const deny = makeDeny(reversible);

  ctx.tools.guard((exec) => {
    if (FS_WRITE_TOOLS.has(String(exec.name || ''))) {
      const target = writeToolTarget(exec);
      if (target && TEMP_LIKE.test(path.basename(target)) && !isTempDropzone(target)) {
        logBlock({ at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '', rule: '临时件落点', ruleId: 'T001', severity: 'block', blockId: randomUUID(), command: target.slice(0, 2000) });
        return ['【临时件落点】这个名字像一次性文件，不许写在这里：', '  ' + target, '', '临时件只写两个地方：', '  1) 会话临时目录：py.cmd dsh-tools\\session-dir.py --print 取 <会话目录>\\临时\\', '  2) dsh-tools 下（临时件样式的单层文件）', '工作区根目录和 .dsh 下都不落临时件——.dsh 那块删不掉，进去就是死垃圾。'].join('\n');
      }
      if (target && SCRIPT_EXT.test(target) && !isScriptDropzone(target, extraDirs, workspaceRoot)) {
        logBlock({ at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '', rule: '脚本落点', ruleId: 'T002', severity: 'block', blockId: randomUUID(), command: target.slice(0, 2000) });
        return ['【脚本落点】脚本不许丢在这里：', '  ' + target, '', '脚本固定放两个地方（2026-12-09 用户定）：', '  1) 会话目录下：<会话目录>\\临时\\（一次性脚本）', '  2) dsh-tools\\（长期工具，写完过 check-script.py）', '工作区根、文档\\、C 盘临时目录、其它盘都不放——散落的脚本正是误删事故的土壤。'].join('\n');
      }
      return undefined;
    }
    const nameLooksShell = /(shell|bash|zsh|terminal|cmd|exec)/i.test(String(exec.name || ''));
    if (!SHELL_TOOLS.has(exec.name) && !CODE_TOOLS.has(exec.name) && !nameLooksShell) return undefined;
    const args = exec.arguments ?? {};
    const isCodeTool = CODE_TOOLS.has(String(exec.name || ''));
    const codePayload = isCodeTool && typeof args.code === 'string' ? args.code : '';
    const command = [args.command, args.code, args.script, args.cmd, args.text].filter((v) => typeof v === 'string').join('\n');
    if (!command.trim()) return undefined;
    const workdir = typeof args.workdir === 'string' ? args.workdir : '';
    const res = analyzeCommand(command, { workdir, extraDirs, workspaceRoot, toolName: exec.name, blockFlat, reversible, blockInline: config.blockInlineDeletes !== false, scanWrapped: config.scanWrappedScripts !== false, code: codePayload });
    if (!res) return undefined;
    const baseLog = { at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '', rule: res.label, ruleId: res.ruleId || res.label, severity: res.severity || 'block', blockId: randomUUID(), command: command.slice(0, 2000) };
    logBlock(baseLog);
    if (res.warn) return undefined;
    return deny({ label: res.label }, command, res.extra || (res.reason ? '命中：' + res.reason : undefined));
  });
}

// 仅给离线测试用
export const __test = {
  scriptViolation, wrappedScriptViolation, resolveScriptPath, insideAllowed, normalizeScriptPath, stripDataPayloads,
  tokenize, splitTopLevel, stripStringLiterals, analyzeCommand, isStandaloneSafeDelete, isSafeMove, extractWrappers, extractInlineCodes,
};

// ─────────────────────────────────────────────────────────────────────────────
// 回收站数据接口（给 Client 的悬浮面板用）
// 只读 + 两个动作：打开目录 / 清空。全部 loopback-only。
// ─────────────────────────────────────────────────────────────────────────────

function sendJson(res, status, body) {
  try {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(body));
  } catch { /* connection gone */ }
}

function isLoopback(req) {
  const rawHost = String((req.headers && req.headers.host) || '').toLowerCase();
  const host = rawHost.startsWith('[') ? rawHost.slice(0, rawHost.indexOf(']') + 1) : rawHost.split(':')[0];
  const hostOk = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  const addr = String((req.socket && req.socket.remoteAddress) || '').toLowerCase();
  const addrOk = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  return hostOk && addrOk;
}

const CONFIG_PATH = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'dsh-safe-delete', 'config.json');

function readConfig() {
  try { return JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) || {}; } catch { return {}; }
}

function writeConfig(patch) {
  const cur = readConfig();
  const next = Object.assign({}, cur, patch);
  try {
    mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 1), 'utf8');
  } catch { /* 写不进去就只在内存里生效 */ }
  return next;
}

function retentionDays() {
  const cfg = readConfig();
  const v = Number(cfg.retentionDays != null ? cfg.retentionDays : process.env.SAFE_DELETE_RETENTION_DAYS);
  return Number.isFinite(v) && v >= 0 ? v : 7;
}

/** 可选回收站位置：默认（每盘根）+ 每个存在的盘符。 */
function trashOptions() {
  const opts = [{ value: '', label: '默认：每个盘根下的 .dsh-trash' }];
  for (let c = 67; c <= 90; c++) {
    const drv = String.fromCharCode(c) + ':\\';
    if (drv.toUpperCase().startsWith('C:')) continue;   // 禁止往系统盘写
    try {
      if (existsSync(drv)) {
        const v = drv + '.dsh-trash';
        opts.push({ value: v, label: v });
      }
    } catch { /* skip */ }
  }
  return opts;
}

/** 把所有已回收条目搬到新位置（同卷改名，跨卷退化为复制+删除）。 */
function migrateTo(target, limit) {
  const dest = path.resolve(target);
  if (/^c:/i.test(dest)) return { ok: false, error: '禁止把回收站放到 C 盘' };
  let moved = 0, failed = 0;
  const items = collect();
  const batch = Number(limit) > 0 ? items.slice(0, Number(limit)) : items;
  for (const e of batch) {
    const rel = path.relative(e.root, e.dir);
    const dst = path.join(dest, rel);
    try {
      mkdirSync(path.dirname(dst), { recursive: true });
      if (existsSync(dst)) { failed += 1; continue; }
      try {
        renameSync(e.dir, dst);
      } catch {
        cpSync(e.dir, dst, { recursive: true });
        rmSync(e.dir, { recursive: true, force: true });
      }
      moved += 1;
    } catch { failed += 1; }
  }
  for (const r of trashRoots()) pruneEmpty(r);
  pruneEmpty(dest);
  return { ok: true, moved, failed, dest, remaining: collect().length };
}

function trashRoots() {
  const roots = new Set();
  const env = (process.env.SAFE_DELETE_TRASH || '').trim();
  if (env) roots.add(path.resolve(env));
  const cfgTrash = String((readConfig().trash || '')).trim();
  if (cfgTrash) roots.add(path.resolve(cfgTrash));
  for (let c = 67; c <= 90; c++) {
    const p = String.fromCharCode(c) + ':\\.dsh-trash';
    try { if (existsSync(p)) roots.add(p); } catch { /* skip */ }
  }
  try {
    const idx = path.join(process.env.LOCALAPPDATA || '', 'dsh-safe-delete', 'index.jsonl');
    if (existsSync(idx)) {
      for (const line of readFileSync(idx, 'utf8').split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try { const d = JSON.parse(s); if (d.root) roots.add(path.resolve(d.root)); } catch { /* skip */ }
      }
    }
  } catch { /* skip */ }
  return [...roots];
}

function walkManifests(dir, depth, out) {
  if (depth <= 0 || out.length > 4000) return;
  let names;
  try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of names) {
    if (!e.isDirectory()) continue;
    const full = path.join(dir, e.name);
    const mf = path.join(full, 'manifest.json');
    if (existsSync(mf)) out.push(mf);
    else walkManifests(full, depth - 1, out);
  }
}

function collect() {
  const entries = [];
  for (const root of trashRoots()) {
    const found = [];
    walkManifests(root, 3, found);
    for (const mf of found) {
      try {
        const d = JSON.parse(readFileSync(mf, 'utf8'));
        const items = Array.isArray(d.items) ? d.items : [];
        const files = items.reduce((n, i) => n + (Number(i.files) || 0), 0);
        const bytes = items.reduce((n, i) => n + (Number(i.bytes) || 0), 0);
        const rel = d.entryRel || d.id;
        let session = d.session || '';
        let turnLabel = d.turnLabel || '';
        if (!session || !turnLabel) {
          const parts = String(rel).split(/[\\/]+/);
          if (!session && parts.length >= 3) session = parts[0];
          if (!turnLabel && parts.length >= 3) turnLabel = parts[1];
        }
        entries.push({
          root,
          id: d.id,
          created: d.created || '',
          session: session || '未命名会话',
          turnLabel: turnLabel || '手动',
          files,
          bytes,
          dir: path.dirname(mf),
        });
      } catch { /* skip */ }
    }
  }
  return entries;
}

function diskInfo() {
  const roots = trashRoots();
  const root = roots.find((r) => { try { return existsSync(r); } catch { return false; } }) || roots[0] || '';
  const vol = root ? path.parse(root).root : '';
  try {
    const st = statfsSync(vol || '.');
    const free = Number(st.bavail) * Number(st.bsize);
    const total = Number(st.blocks) * Number(st.bsize);
    const cfg = readConfig();
    const lowGb = Number(cfg.lowFreeGb != null ? cfg.lowFreeGb : (process.env.SAFE_DELETE_LOW_FREE_GB || 1));
    const lowPct = Number(cfg.lowPercent != null ? cfg.lowPercent : 5);
    const low = total > 0
      ? (free / total) * 100 < lowPct || free < lowGb * 1024 * 1024 * 1024
      : false;
    return { root: vol, free, total, low, lowGb, lowPct };
  } catch {
    return { root: vol, free: 0, total: 0, low: false };
  }
}

function summarize() {
  const entries = collect();
  const bySession = new Map();
  const byRoot = new Map();
  for (const e of entries) {
    if (!byRoot.has(e.root)) {
      byRoot.set(e.root, { root: e.root, drive: driveOf(e.root), files: 0, bytes: 0, count: 0 });
    }
    const rb = byRoot.get(e.root);
    rb.files += e.files;
    rb.bytes += e.bytes;
    rb.count += 1;
    if (!bySession.has(e.session)) {
      let ctime = 0;
      try { ctime = statSync(path.join(e.root, e.session)).birthtimeMs || 0; } catch { /* skip */ }
      bySession.set(e.session, { name: e.session, files: 0, bytes: 0, createdAt: ctime, lastAt: '', turns: new Map(), roots: new Set() });
    }
    const s = bySession.get(e.session);
    s.roots.add(e.root);
    s.files += e.files;
    s.bytes += e.bytes;
    if (e.created && String(e.created) > String(s.lastAt || '')) s.lastAt = e.created;
    if (!s.turns.has(e.turnLabel)) {
      const m = /^第(\d+)轮$/.exec(e.turnLabel);
      s.turns.set(e.turnLabel, {
        label: e.turnLabel,
        turn: m ? Number(m[1]) : 0,
        files: 0,
        bytes: 0,
        createdAt: e.created,
        lastAt: e.created,
      });
    }
    const t = s.turns.get(e.turnLabel);
    t.files += e.files;
    t.bytes += e.bytes;
    if (e.created && (!t.createdAt || e.created < t.createdAt)) t.createdAt = e.created;
    if (e.created && String(e.created) > String(t.lastAt || '')) t.lastAt = e.created;
  }
  const sessions = [...bySession.values()].map((s) => {
    const turns = [...s.turns.values()].sort((a, b) => b.turn - a.turn);
    const roots = [...s.roots];
    return {
      name: s.name, files: s.files, bytes: s.bytes, createdAt: s.createdAt, lastAt: s.lastAt, turns,
      roots, drive: roots.map(driveOf).join(' / '),
    };
  });
  sessions.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const latest = entries.slice().sort((a, b) => String(b.created).localeCompare(String(a.created)))[0];
  const current = latest ? sessions.find((s) => s.name === latest.session) || null : null;
  const total = sessions.reduce((acc, s) => ({ files: acc.files + s.files, bytes: acc.bytes + s.bytes }), { files: 0, bytes: 0 });
  const ret = retentionDays();
  return { ok: true, sessions, current, total, retentionDays: ret, count: entries.length, disk: diskInfo(), byRoot: [...byRoot.values()] };
}

/** 回收站所在的盘符（C: / D: …），面板用它标出处。 */
function driveOf(p) {
  try {
    return (path.parse(path.resolve(p)).root || '').replace(/[\\/]+$/, '') || '?';
  } catch {
    return '?';
  }
}

/** 自底向上剪掉空目录（只删空目录，不碰文件）。 */
function pruneEmpty(root) {
  let pruned = 0;
  for (let round = 0; round < 40; round++) {
    let changed = false;
    const walk = (dir) => {
      let entries = [];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const full = path.join(dir, e.name);
        walk(full);
        try {
          if (readdirSync(full).length === 0) {
            rmdirSync(full);
            pruned += 1;
            changed = true;
          }
        } catch { /* 占用中就先留着 */ }
      }
    };
    walk(root);
    if (!changed) break;
  }
  return pruned;
}

function emptyTrash(onlyRoot) {
  let removed = 0;
  let freed = 0;
  const roots = new Set();
  const want = String(onlyRoot || '').trim().toLowerCase();
  for (const e of collect()) {
    if (want && String(e.root).toLowerCase() !== want) continue;
    try {
      freed += e.bytes;
      rmSync(e.dir, { recursive: true, force: true });
      removed += 1;
      roots.add(e.root);
    } catch { /* keep going */ }
  }
  let pruned = 0;
  for (const root of roots) pruned += pruneEmpty(root);
  return { ok: true, removed, freed, pruned, roots: [...roots] };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 65536) raw = raw.slice(0, 65536); });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function safeName(v) {
  const s = String(v == null ? '' : v);
  if (!s || s === '.' || s === '..') return '';
  if (/[\\/:*?"<>|]/.test(s)) return '';
  return s;
}

/** 删掉某个一级（会话）或二级（轮次）目录。目录已经不在了也算成功。 */
function deleteScope(session, turn) {
  const name = safeName(session);
  const turnName = turn ? safeName(turn) : '';
  if (!name || (turn && !turnName)) return { ok: false, error: 'bad name' };
  let removed = 0;
  let freed = 0;
  const touchedRoots = new Set();
  // 删不掉的条目必须报出去，不能静默成功（2026-10-30 修）：
  // 文件被占用时 rmSync 会抛 EBUSY/EPERM，目录和 manifest.json 都还在 ——
  // 清单是按磁盘上的 manifest 扫出来的，所以那条会继续出现，而界面却显示"已删除"。
  const failed = [];
  for (const e of collect()) {
    if (e.session !== name) continue;
    if (turn && e.turnLabel !== turnName) continue;
    touchedRoots.add(e.root);
    try {
      rmSync(e.dir, { recursive: true, force: true });
      removed += 1;
      freed += e.bytes;
    } catch (err) {
      failed.push({
        dir: e.dir,
        session: name,
        turn: turnName,
        error: String((err && (err.code || err.message)) || err),
      });
    }
  }
  // 删完统一剪掉空目录（轮次 / 会话）
  for (const root of touchedRoots) pruneEmpty(root);
  return {
    ok: failed.length === 0,
    removed,
    freed,
    failed,
    alreadyGone: removed === 0 && failed.length === 0,
  };
}

function installRoutes(ctx) {
  const web = ctx.webServer || (ctx.get && ctx.get('webServer'));
  if (!web) return;
  const guard = (req, res, want) => {
    if (!isLoopback(req)) { sendJson(res, 403, { ok: false, error: 'loopback only' }); return false; }
    if (req.method !== want && !(want === 'GET' && req.method === 'HEAD')) {
      sendJson(res, 405, { ok: false, error: want + ' only' });
      return false;
    }
    return true;
  };

  ctx.effect(() => web.register({
    kind: 'exact',
    path: '/safe-delete/api/config',
    handler: (req, res) => {
      if (!isLoopback(req)) { sendJson(res, 403, { ok: false, error: 'loopback only' }); return; }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const cfg = readConfig();
        sendJson(res, 200, {
          ok: true,
          trashDir: cfg.trash || '',
          retentionDays: retentionDays(),
          effectiveRoots: trashRoots(),
          options: trashOptions(),
          configPath: CONFIG_PATH,
        });
        return;
      }
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET or POST only' }); return; }
      readJsonBody(req).then((body) => {
        const patch = {};
        if (typeof body.trash === 'string') {
          const v = body.trash.trim();
          if (/^c:/i.test(v)) { sendJson(res, 400, { ok: false, error: '禁止把回收站放到 C 盘' }); return; }
          patch.trash = v;
        }
        if (body.lowFreeGb != null) {
          const g = Number(body.lowFreeGb);
          if (!Number.isFinite(g) || g < 0) { sendJson(res, 400, { ok: false, error: 'lowFreeGb 非法' }); return; }
          patch.lowFreeGb = g;
        }
        if (body.retentionDays != null) {
          const d = Number(body.retentionDays);
          if (!Number.isFinite(d) || d < 0 || d > 3650) {
            sendJson(res, 400, { ok: false, error: 'retentionDays 必须是 0–3650 的数字' });
            return;
          }
          patch.retentionDays = d;
        }
        const next = writeConfig(patch);
        sendJson(res, 200, { ok: true, config: next, effectiveRoots: trashRoots() });
      });
    },
  }), 'safe-delete-guard: config route');


  ctx.effect(() => web.register({
    kind: 'exact',
    path: '/safe-delete/api/migrate',
    handler: (req, res) => {
      if (!isLoopback(req)) { sendJson(res, 403, { ok: false, error: 'loopback only' }); return; }
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST only' }); return; }
      const cfg = readConfig();
      const target = String(cfg.trash || '').trim();
      if (!target) { sendJson(res, 400, { ok: false, error: '未设置自定义位置' }); return; }
      readJsonBody(req).then((body) => {
        try { sendJson(res, 200, migrateTo(target, body && body.limit)); }
        catch (e) { sendJson(res, 500, { ok: false, error: String(e) }); }
      });
    },
  }), 'safe-delete-guard: migrate route');

  ctx.effect(() => web.register({
    kind: 'exact',
    path: '/safe-delete/api/trash',
    handler: (req, res) => {
      if (!guard(req, res, 'GET')) return;
      try { sendJson(res, 200, summarize()); } catch (e) { sendJson(res, 500, { ok: false, error: String(e) }); }
    },
  }), 'safe-delete-guard: trash route');


  ctx.effect(() => web.register({
    kind: 'exact',
    path: '/safe-delete/api/delete',
    handler: (req, res) => {
      if (!guard(req, res, 'POST')) return;
      readJsonBody(req).then((body) => {
        try {
          const out = deleteScope(body && body.session, body && body.turn);
          sendJson(res, out.ok ? 200 : 400, out);
        } catch (e) { sendJson(res, 500, { ok: false, error: String(e) }); }
      });
    },
  }), 'safe-delete-guard: delete route');

  ctx.effect(() => web.register({
    kind: 'exact',
    path: '/safe-delete/api/open',
    handler: (req, res) => {
      if (!guard(req, res, 'POST')) return;
      readJsonBody(req).then((body) => {
        const want = String((body && body.root) || '').trim();
        const roots = trashRoots();
        if (!roots.length) { sendJson(res, 200, { ok: false, error: 'trash not found' }); return; }
        const pick = want
          ? roots.find((r) => r.toLowerCase() === want.toLowerCase())
          : (roots.find((r) => { try { return existsSync(r); } catch { return false; } }) || roots[0]);
        if (!pick) { sendJson(res, 200, { ok: false, error: 'root not found' }); return; }
        try {
          mkdirSync(pick, { recursive: true });
          spawn('explorer.exe', [pick], { detached: true, stdio: 'ignore' }).unref();
        } catch { /* ignore */ }
        sendJson(res, 200, { ok: true, path: pick, drive: driveOf(pick) });
      });
    },
  }), 'safe-delete-guard: open route');

  ctx.effect(() => web.register({
    kind: 'exact',
    path: '/safe-delete/api/empty',
    handler: (req, res) => {
      if (!guard(req, res, 'POST')) return;
      readJsonBody(req).then((body) => {
        try { sendJson(res, 200, emptyTrash(body && body.root)); }
        catch (e) { sendJson(res, 500, { ok: false, error: String(e) }); }
      });
    },
  }), 'safe-delete-guard: empty route');
}

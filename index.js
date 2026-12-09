/**
 * safe-delete-guard — 在工具执行前拦下永久删除命令（Host 插件）
 *
 * 它解决的问题
 *   可逆删除工具只在"被调用"时生效；真正的事故常常是命令直接绕过它，
 *   例如用一层 cmd /c 清缓存，引号转义把参数塌成盘根，递归删掉整个盘。
 *   这里挂一个全局 tools.guard，在**执行前**看命令字符串：命中破坏性删除
 *   就拒绝，并在拒绝消息里给出可逆工具的替代命令。
 *
 * 拦截口径（宁严勿松，但每条都说明怎么放行）
 *   递归/整盘：rd /s、del /s、Remove-Item -Recurse、rm -r*、format、diskpart、
 *              Clear-RecycleBin、cipher /w、sdelete、shred、mkfs、shutil.rmtree、
 *              fs.rmSync、robocopy /MIR
 *   单点永久删除：del、erase、Remove-Item、rm、unlink、os.remove、git clean -f
 *   命令包装：cmd /c 一律拒（套一层，内容不可见）
 *   脚本文件：.cmd/.bat/.ps1 只允许跑"工具目录"里的，其余先看内容再说
 *   放行：命令里出现可逆工具（默认 safe-delete.py）、或带 -WhatIf（只看不删）
 *
 * 配置（cordis.patch.yml 的 config）
 *   reversibleCommand  string   可逆删除命令前缀，默认 'py.cmd dsh-tools\\safe-delete.py'
 *   allowScriptDirs    string[] 额外允许运行脚本的目录（绝对路径）
 *   blockFlatDeletes   boolean  单点删除是否也拦，默认 true
 *
 * 边界（README「已知的边界」有完整版）
 *   只看命令行字符串：脚本文件内容、生成出来的子表达式看不见。
 */

import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const SHELL_TOOLS = new Set([
  'pwsh', 'bash', 'shell', 'powershell',
  // 其它 harness / 客户端的同类工具名（2026-11-01 补：名字不认识时会 fail-open 放行，等于没装）
  'ops_bash', 'terminal_send', 'terminal', 'run_shell', 'shell_exec', 'exec',
]);
// 代码执行类只匹配"强模式"（递归/整盘），避免把普通代码里的 remove 当删除命令
const CODE_TOOLS = new Set(['run_code', 'node', 'python']);

// 递归 / 整盘 / 抹除
const RECURSIVE = [
  { re: /\b(rd|rmdir)\s+\/s\b/i, label: 'rd /s（递归删目录）' },
  { re: /\bdel\b[^\n]*?\s\/s\b/i, label: 'del /s（递归删文件）' },
  { re: /\bremove-item\b[^\n]*?-recurse/i, label: 'Remove-Item -Recurse' },
  { re: /\brm\s+-[a-z]*r/i, label: 'rm -r / -rf' },
  { re: /\bformat\s+[a-z]:/i, label: 'format（格式化磁盘）' },
  { re: /\bdiskpart\b/i, label: 'diskpart' },
  { re: /\bclear-recyclebin\b/i, label: 'Clear-RecycleBin' },
  { re: /\bcipher\s+\/w/i, label: 'cipher /w' },
  { re: /\bsdelete\b/i, label: 'sdelete' },
  { re: /\b(shred|mkfs)\b/i, label: 'shred / mkfs' },
  { re: /\bshutil\.rmtree\b/i, label: 'shutil.rmtree' },
  { re: /\b(rmSync|rmdirSync|unlinkSync)\b/i, label: 'Node fs.rmSync / rmdirSync' },
  { re: /\brobocopy\b[^\n]*\/mir\b/i, label: 'robocopy /MIR（镜像会删多余文件）' }
];

// 单点永久删除（不进回收站）
const FLAT = [
  { re: /\b(del|erase)\b/i, label: 'del / erase' },
  { re: /\bremove-item\b/i, label: 'Remove-Item' },
  { re: /\brm\s+/i, label: 'rm' },
  { re: /\bunlink\s+/i, label: 'unlink' },
  { re: /\bos\.remove\(|\bos\.unlink\(/i, label: 'Python os.remove / os.unlink' },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, label: 'git clean -f' }
];

// 改名 / 移动：一律不许（2026-11-02 用户定：可以删除，但不能改名或移动）
const MOVE = [
  { re: /\bmove-item\b/i, label: 'Move-Item（移动/改名）' },
  { re: /\brename-item\b/i, label: 'Rename-Item（改名）' },
  { re: /\bmv\s+-|\bmv\s+\S+\s+\S+/i, label: 'mv（移动/改名）' },
  { re: /\brobocopy\b[^\n]*?\/(?:mov|move)\b/i, label: 'robocopy /MOV' }
];

// 写文件类工具：2026-11-02 起要管"临时件落在哪"
const FS_WRITE_TOOLS = new Set(['write', 'edit', 'fs_write', 'fs_edit', 'apply_patch']);

// 脚本类扩展名：2026-12-09 用户定「脚本固定放工作区、会话对应目录下」，
// 写脚本不许丢在工作区根/文档/C盘临时目录/桌面上（散落的脚本正是误删事故的土壤）。
const SCRIPT_EXT = /\.(py|ps1|cmd|bat|sh|js|mjs|cjs|vbs|rb|pl)$/i;

// 允许放脚本的落点：会话临时目录、dsh-tools、dsh-plugins 项目、技能脚本目录，
// 以及配置里的 allowScriptDirs（绝对路径）。
function isScriptDropzone(p, extraDirs, workspaceRoot) {
  const norm = String(p).replace(/\//g, '\\').toLowerCase();
  const ws = String(workspaceRoot || 'D:\\Harness工作区').replace(/[\\/]+$/, '').toLowerCase() + '\\';
  if (/\\会话\\[^\\]+\\临时\\/.test(norm)) return true;
  if (norm.startsWith(ws + 'dsh-tools\\')) return true;
  if (norm.startsWith(ws + 'dsh-plugins\\')) return true;
  if (norm.startsWith('.dsh\\skills\\') || norm.includes(ws + '.dsh\\skills\\')) return true;
  return (Array.isArray(extraDirs) ? extraDirs : []).some((d) => norm.startsWith(String(d) + '\\'));
}

// 看起来像临时件的名字
const TEMP_LIKE = /^_|\.(log|tmp|bak|old|orig|swp)$|\.bak-/i;

// 允许放临时件的落点：会话临时目录、dsh-tools 下的 _ 开头脚本
function isTempDropzone(p) {
  const norm = String(p).replace(/\//g, '\\').toLowerCase();
  if (/\\会话\\[^\\]+\\临时\\/.test(norm)) return true;
  if (/\\dsh-tools\\[^\\]+$/.test(norm)) return true;
  return false;
}

// 命令包装：外面套一层 cmd，里面是什么看不见
const CMD_C = /\bcmd(\.exe)?\s+\/c\b/i;

// 允许运行脚本的"工具目录"特征（按路径段判断，不绑死某台机器的绝对路径）
const TOOL_SEGMENTS = [
  '\\dsh-tools\\', '\\dsh-plugins\\',
  '\\.dsh\\skills\\', '\\.dsh\\workflows\\', '\\.dsh\\plugins\\', '\\.dsh\\bin\\'
];

// 已知的、内容可信的工具包装器（裸名即可运行）
const TOOL_WRAPPERS = new Set([
  'py.cmd', 'py.ps1', 'boot.cmd', 'cross_ocr.cmd', 'moss-transcribe.cmd',
  'dsh-doctor.cmd', 'dsh-web.cmd', 'plugin.cmd', 'asar.cmd', 'fix-ports.cmd'
]);

const DEFAULT_REVERSIBLE = 'py.cmd dsh-tools\\safe-delete.py';

// 包在 py.cmd / python 里跑的脚本：外层是可信工具，里面可能是任意代码。
// 2026-12-09 事故复盘：rm_stray.py 用 glob+os.remove 删了 35 个文件——py.cmd 被白名单整段跳过，
// 脚本内容从没被看过。现在：非工具目录的脚本要先读内容，含直接删除调用就拒。
const WRAPPER_SCRIPT_TOOLS = new Set(['py.cmd', 'py.ps1', 'py', 'python', 'python.exe']);
const PY_INTERPRETERS = new Set(['py', 'python', 'python.exe']);
const SCRIPT_FILE_EXT = /\.(py|js|mjs|cjs)$/i;
const DELETE_IN_SOURCE = [
  { re: /\bos\.remove\s*\(|\bos\.unlink\s*\(|\bshutil\.rmtree\b|\bPath\([^)]*\)\.unlink\s*\(/i, label: 'Python 直接删文件（os.remove / os.unlink / shutil.rmtree / Path.unlink）' },
  { re: /\b(rmSync|rmdirSync|unlinkSync)\b|\bfs\.(unlink|rm)\s*\(/i, label: 'Node fs 直接删文件（fs.unlink / fs.rm / *Sync）' },
];
const SAFE_HINT_IN_SOURCE = /safe-delete\.py|send2trash|--dry-run|--whatif|回收站/i;

function logBlock(entry) {
  const line = JSON.stringify(entry) + '\n';
  const dirs = [];
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'dsh-safe-delete'));
  dirs.push(path.join(os.tmpdir(), 'dsh-safe-delete'));
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(path.join(dir, 'guard.jsonl'), line, 'utf8');
      return;
    } catch {
      /* 换下一个位置；审计失败不影响拦截 */
    }
  }
}

function makeDeny(reversible) {
  return function deny(hit, command, extra) {
    const shown = command.replace(/\s+/g, ' ').trim().slice(0, 300);
    const lines = [
      `【删除拦截】这条命令会永久删除文件，而且不进回收站：${hit.label}`,
      `命令：${shown}`,
      ''
    ];
    if (extra) lines.push(extra, '');
    lines.push(
      '删除一律走可逆工具，别直接删。改成：',
      `  ${reversible} "<路径>" --dry-run   先看清单（展开后的绝对路径 + 文件数）`,
      `  ${reversible} "<路径>"             回收进隔离区（可还原）`,
      '真删（不可逆）才用 --purge <id> --yes。',
      '只在预览不落地的话，PowerShell 命令加 -WhatIf 也能放行。'
    );
    return lines.join('\n');
  };
}

// 数据载荷的旗标：后面那个引号段落是"内容"，不是"命令"。
// 2026-11-02 实测动机：一条 B 站回复里出现删除命令的字面量，被本插件误拦。
const DATA_FLAGS = new Set([
  '-body', '--body', '--message', '-m', '--comment', '--text', '--desc',
  '--description', '--prompt', '-d', '--data', '--data-binary', '--data-raw',
  '--data-urlencode', '-f', '--field', '-h', '--header', '--title', '--subject'
]);

// 执行载荷的旗标：后面那个引号段落**是**命令，必须扫。
const EXEC_FLAGS = new Set([
  '-c', '-command', '--command', '-lc', '-c:', '/c', '/k', '-encodedcommand'
]);

// here-string / 变量赋值：内容本体不当命令看（PowerShell @' .. '@、@\" .. \"@）
const HERESTRING = /@['"]\n?[\s\S]*?\n?['"]@/g;

// 只往屏幕/日志吐字、不执行东西的命令：它后面的引号段落都是说明文字
const DATA_SINKS = new Set([
  'echo', 'write-output', 'write-host', 'write-information', 'write-verbose',
  'write-warning', 'print', 'printf', 'logger', 'msg'
]);

function stripDataPayloads(text) {
  if (!text) return '';
  let src = text.replace(HERESTRING, ' ');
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
        // 反斜杠转义：JSON 里的 \" 是内容，不能当引号闭合
        if (src[j] === '\\' && j + 1 < src.length) { buf += src[j] + src[j + 1]; j += 2; continue; }
        if (src[j] === '`' && quote === '"') { buf += src[j + 1] ?? ''; j += 2; continue; }
        if (src[j] === quote) {
          // PowerShell 的 '' 转义
          if (quote === "'" && src[j + 1] === "'") { buf += "'"; j += 2; continue; }
          break;
        }
        buf += src[j];
        j += 1;
      }
      const isData = (DATA_FLAGS.has(lastFlag) || DATA_SINKS.has(lastFlag)) && !EXEC_FLAGS.has(lastFlag);
      // 数据段落用占位符替换，保留长度感但不带命令词
      out += isData ? ' <data> ' : (' ' + buf + ' ');
      i = j + 1;
      lastFlag = '';
      continue;
    }
    if (/\s/.test(ch)) { out += ch; i += 1; continue; }
    // 读一个裸 token 作为"可能是旗标"
    let k = i;
    let tok = '';
    while (k < src.length && !/\s/.test(src[k]) && src[k] !== '"' && src[k] !== "'") {
      tok += src[k];
      k += 1;
    }
    out += tok;
    lastFlag = tok.toLowerCase().replace(/^&\s*/, '');
    i = k;
  }
  return out;
}

function normalizeScriptPath(p) {
  let s = String(p).trim();
  // MSYS / Git-Bash 风格：/c/Users/x → c:/Users/x
  const msys = s.match(/^\/([a-zA-Z])\/(.*)$/);
  if (msys) s = msys[1] + ':/' + msys[2];
  // UNC（\\server\share）先保住前缀，否则下面的斜杠折叠会把它压坏
  const unc = /^\\\\/.test(s);
  if (!unc) s = s.replace(/\//g, '\\');
  s = s.replace(/\\{2,}/g, '\\');
  if (unc) s = '\\\\' + s.replace(/^\\+/, '');
  return s.toLowerCase();
}

function cdBases(text) {
  // 2026-12-09 三次修：pwsh 里常用 `cd '<目录>'; py.cmd '相对脚本'`，没有 workdir 参数时
  // 只靠 path.resolve 会落到客户端进程 CWD，找不到脚本 → 静默放行。这里把 cd 目标也当解析基准。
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
  // 返回候选绝对路径（小写、统一斜杠）。workdir 没给时依次尝试 cd 基准与进程 CWD——
  // 2026-12-09 二次修：pwsh 里用 `cd ...;` 而不是 workdir 参数时，相对路径曾解析失败被误拒。
  const raw = String(tok).trim();
  const rel = raw.replace(/^\.?[\\/]/, '');
  const out = [];
  if (/^[a-z]:[\\/]/i.test(raw) || /^\\\\/.test(raw)) {
    out.push(normalizeScriptPath(raw));
  } else {
    const wd = String(workdir || '').replace(/[\\/]+$/, '');
    if (wd) out.push(normalizeScriptPath(wd + '\\' + rel));
    for (const b of Array.isArray(bases) ? bases : []) {
      const base = String(b || '').replace(/[\\/]+$/, '');
      if (!base) continue;
      if (/^[a-z]:[\\/]/i.test(base) || /^\\\\/.test(base)) out.push(normalizeScriptPath(base + '\\' + rel));
      try { out.push(normalizeScriptPath(path.resolve(base, rel))); } catch { /* ignore */ }
    }
    try { out.push(normalizeScriptPath(path.resolve(raw))); } catch { /* ignore */ }
  }
  return Array.from(new Set(out));
}

function insideAllowed(norms, extraDirs) {
  // 2026-12-09 修：没有 workdir 时相对路径前面少一个 '\'，曾把 .\dsh-tools\backup-core.cmd 误判成外部脚本
  const list = Array.isArray(norms) ? norms : [norms];
  return list.some((norm) => {
    const probe = '\\' + norm.replace(/^\\+/, '');
    if (TOOL_SEGMENTS.some((s) => probe.includes(s))) return true;
    return extraDirs.some((d) => probe.startsWith(d + '\\') || probe === d);
  });
}

function wrappedScriptViolation(text, workdir, extraDirs) {
  const bases = cdBases(text);
  for (const seg of text.split(/[\n;|&]+/)) {
    const toks = seg.trim().split(/[\s"'`]+/).filter(Boolean);
    for (let i = 0; i < toks.length; i++) {
      const low = toks[i].toLowerCase().replace(/^.*[\\/]/, '');
      const prev = i > 0 ? toks[i - 1].toLowerCase().replace(/^.*[\\/]/, '') : '';
      let script = '';
      if (WRAPPER_SCRIPT_TOOLS.has(low)) {
        for (let j = i + 1; j < toks.length; j++) {
          if (SCRIPT_FILE_EXT.test(toks[j])) { script = toks[j]; break; }
        }
      } else if (SCRIPT_FILE_EXT.test(low) && (i === 0 || PY_INTERPRETERS.has(prev))) {
        script = toks[i];
      }
      if (!script) continue;
      const cands = resolveScriptPath(script, workdir, bases);
      if (insideAllowed(cands, extraDirs)) continue; // 工具目录里的脚本按旧约定信任（它们自己走 safe-delete）
      let found = '';
      for (const c of cands) {
        try { if (statSync(c).isFile()) { found = c; break; } } catch { /* try next */ }
      }
      if (!found) continue; // 找不到就别拦：命令自己会报"文件不存在"，不制造假阳性
      const st = statSync(found);
      if (st.size > 2 * 1024 * 1024) return { script, reason: '脚本太大，执行前读不全' };
      let src = '';
      try { src = readFileSync(found, 'utf8'); } catch { src = ''; }
      if (SAFE_HINT_IN_SOURCE.test(src)) continue;
      const hit = DELETE_IN_SOURCE.find((p) => p.re.test(src));
      if (hit) return { script, reason: hit.label };
    }
  }
  return null;
}

function scriptViolation(text, workdir, extraDirs) {  const CALL_WORDS = new Set(['start', 'call', '-file', '-f']);
  // 只在"命令位"检查：每条命令的首 token，或 start/call/-File 后面那个。
  // 否则 Set-Content 写一个 .ps1 也会被误判成执行它。
  const bases = cdBases(text);
  for (const seg of text.split(/[\n;|&]+/)) {
    const toks = seg.trim().split(/[\s"'`]+/).filter(Boolean);
    for (let i = 0; i < toks.length; i++) {
      const low = toks[i].toLowerCase();
      const prev = i > 0 ? toks[i - 1].toLowerCase() : '';
      if (i !== 0 && !CALL_WORDS.has(prev)) continue;
      if (!/\.(cmd|bat|ps1)$/.test(low)) continue;
      const base = low.split(/[\\/]/).pop();
      if (TOOL_WRAPPERS.has(base)) continue;
      const norm = resolveScriptPath(toks[i], workdir, bases);
      if (insideAllowed(norm, extraDirs)) continue;
      return toks[i];
    }
  }
  return null;
}

export const name = 'safe-delete-guard';
export const inject = ['tools', 'webServer'];

export function apply(ctx, config = {}) {
  try { installRoutes(ctx); } catch (e) { console.error('[safe-delete-guard] routes:', e); }
  const reversible = typeof config.reversibleCommand === 'string' && config.reversibleCommand.trim()
    ? config.reversibleCommand.trim()
    : DEFAULT_REVERSIBLE;
  const extraDirs = Array.isArray(config.allowScriptDirs)
    ? config.allowScriptDirs
        .filter((d) => typeof d === 'string' && d.trim())
        .map((d) => d.trim().toLowerCase().replace(/[\\/]+$/, ''))
    : [];
  const blockFlat = config.blockFlatDeletes !== false;
  const workspaceRoot = typeof config.workspaceRoot === 'string' && config.workspaceRoot.trim()
    ? config.workspaceRoot.trim()
    : 'D:\\Harness工作区';
  const deny = makeDeny(reversible);

  ctx.tools.guard((exec) => {
    // 写文件类工具：临时件只许落在会话临时目录 / dsh-tools（2026-11-02 用户定）
    if (FS_WRITE_TOOLS.has(String(exec.name || ''))) {
      const target = String((exec.arguments && (exec.arguments.file_path || exec.arguments.path)) || '');
      if (target && TEMP_LIKE.test(path.basename(target)) && !isTempDropzone(target)) {
        logBlock({
          at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '',
          rule: '临时件落点', command: target.slice(0, 2000),
        });
        return [
          '【临时件落点】这个名字像一次性文件，不许写在这里：',
          '  ' + target,
          '',
          '临时件只写两个地方：',
          '  1) 会话临时目录：py.cmd dsh-tools\\session-dir.py --print 取 <会话目录>\\临时\\',
          '  2) dsh-tools 下 _ 开头的一次性脚本',
          '工作区根目录和 .dsh 下都不落临时件——.dsh 那块删不掉，进去就是死垃圾。',
        ].join('\n');
      }
      if (target && SCRIPT_EXT.test(target) && !isScriptDropzone(target, extraDirs, workspaceRoot)) {
        logBlock({
          at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '',
          rule: '脚本落点', command: target.slice(0, 2000),
        });
        return [
          '【脚本落点】脚本不许丢在这里：',
          '  ' + target,
          '',
          '脚本固定放两个地方（2026-12-09 用户定）：',
          '  1) 会话目录下：<会话目录>\\临时\\（一次性脚本）',
          '  2) dsh-tools\\（长期工具，写完过 check-script.py）',
          '工作区根、文档\\、C 盘临时目录、其它盘都不放——散落的脚本正是误删事故的土壤。',
        ].join('\n');
      }
      return undefined;
    }

    // 兜底：工具名里含 shell / bash / terminal / cmd 的一律按 shell 处理，
    // 避免"换了个 harness 就整机不设防"（fail-closed 优先于漏拦）
    const nameLooksShell = /(shell|bash|zsh|terminal|cmd|exec)/i.test(String(exec.name || ''));
    if (!SHELL_TOOLS.has(exec.name) && !CODE_TOOLS.has(exec.name) && !nameLooksShell) return undefined;
    const args = exec.arguments ?? {};
    const command = [args.command, args.code, args.script, args.cmd, args.text]
      .filter((v) => typeof v === 'string')
      .join('\n');
    if (!command.trim()) return undefined;

    // 可逆通道与只读预览，放行
    if (/safe-delete\.py/i.test(command)) return undefined;
    if (/-whatif\b/i.test(command)) return undefined;

    // 2026-12-09 修：here-string 是数据不是命令，先剥掉再查脚本/命令位，
    // 否则测试/生成脚本里出现的 `py.cmd "…"` 会被当成真实调用误拦。
    const hay = command.replace(HERESTRING, ' ').replace(/\s+/g, ' ');
    const workdir = typeof args.workdir === 'string' ? args.workdir : '';

    if (CMD_C.test(hay)) {
      logBlock({
        at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '',
        rule: 'cmd /c（套脚本）', command: command.slice(0, 2000)
      });
      return deny(
        { label: 'cmd /c（再用一层 cmd 套命令，内容不可见）' },
        command,
        '命令直接写；需要跑工具就用工具目录里的脚本（py.cmd 等），不要用 cmd /c 套一层。'
      );
    }

    const bad = scriptViolation(hay, workdir, extraDirs);
    if (bad) {
      logBlock({
        at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '',
        rule: '外部脚本 ' + bad, command: command.slice(0, 2000)
      });
      return deny(
        { label: `非工具目录的脚本：${bad}` },
        command,
        '脚本内容没法在执行前看清。先 read 它、确认没有删除逻辑，再单独跑；或把它挪进工具目录。'
      );
    }

    const isShell = SHELL_TOOLS.has(exec.name) || nameLooksShell;
    const flatInCode = config.codeFlatDeletes !== false
      && (exec.name === 'python' || exec.name === 'node');
    // 2026-12-09：`py.cmd -c "import os; os.remove(...)"` 绕开脚本文件检查的形态，
    // 命令里出现 python/node 的 -c/-e 内联代码 + 删除调用，直接拒（要求写成脚本或走 safe-delete.py）。
    if (config.blockInlineDeletes !== false
        && /\b(py\.cmd|python(?:\.exe)?|py|node|node\.exe)\b[^\n|;&]{0,80}\s-(c|e)\s/i.test(hay)
        && DELETE_IN_SOURCE.some((p) => p.re.test(hay))) {
      logBlock({
        at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '',
        rule: '内联代码直接删除', command: command.slice(0, 2000)
      });
      return deny(
        { label: '内联代码里直接删文件（python/node -c）' },
        command,
        '内联删除看不见目标清单。写成脚本并走可逆工具：\n'
          + `  ${reversible} "<路径>" --dry-run\n`
          + `  ${reversible} "<路径>"`
      );
    }
    const wrapped = config.scanWrappedScripts === false
      ? null
      : wrappedScriptViolation(hay, workdir, extraDirs);
    if (wrapped) {
      logBlock({
        at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '',
        rule: '包装脚本 ' + wrapped.script, command: command.slice(0, 2000)
      });
      return deny(
        { label: `py.cmd/python 跑的非工具脚本：${wrapped.script}` },
        command,
        [
          '它不在工具目录里，且内容命中「' + wrapped.reason + '」。',
          '执行前先 read 它；确认要删就走可逆工具（脚本里也调用它）：',
          `  ${reversible} "<路径>" --dry-run`,
          `  ${reversible} "<路径>"`,
          '临时清理脚本只允许删自己的中间产物，不许按名字/通配批量删。',
        ].join('\n')
      );
    }
    const list = (isShell || flatInCode) ? RECURSIVE.concat(blockFlat ? FLAT : []) : RECURSIVE;
    // 只看"命令位"：把 -Body / --message / -d 这类数据载荷里的引号段落剔掉。
    // 否则一句普通回复（评论/提交信息/JSON）里出现删除命令的字面量就会被误拦。
    const cmdOnly = stripDataPayloads(command);
    const moveHit = MOVE.find((p) => p.re.test(cmdOnly.replace(/\s+/g, ' ')));
    if (moveHit) {
      logBlock({
        at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '',
        rule: moveHit.label, command: command.slice(0, 2000)
      });
      return [
        `【改名/移动拦截】${moveHit.label} 一律不做（2026-11-02 用户定）。`,
        `命令：${command.replace(/\s+/g, ' ').trim().slice(0, 300)}`,
        '',
        '可以删除，但不可以改名或移动。要清理就删（走可逆工具）：',
        `  ${reversible} "<路径>" --dry-run`,
        `  ${reversible} "<路径>"`,
      ].join('\n');
    }
    const hit = list.find((p) => p.re.test(cmdOnly.replace(/\s+/g, ' ')));
    if (!hit) return undefined;

    logBlock({
      at: new Date().toISOString(), tool: exec.name, agent: exec.agent?.id ?? '',
      rule: hit.label, command: command.slice(0, 2000)
    });
    return deny(hit, command);
  });
}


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
  const host = String((req.headers && req.headers.host) || '').toLowerCase().split(':')[0];
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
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

// 仅给离线测试用（node test/guard.test.mjs 直接 import 这三个纯函数）
export const __test = { scriptViolation, wrappedScriptViolation, resolveScriptPath, insideAllowed };
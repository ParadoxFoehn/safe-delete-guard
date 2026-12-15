// 离线回归：新版守卫的核心判断（不启动 DSH，不触碰真实删除）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __test } from '../index.js';

const { analyzeCommand } = __test;
const WS = 'D:\\Harness工作区';
let pass = 0, fail = 0;
function opts(workdir = WS, extra = []) {
  return { workdir, extraDirs: extra, workspaceRoot: WS, toolName: 'pwsh',
    blockInline: true, scanWrapped: true, blockFlat: true,
    reversible: 'py.cmd dsh-tools\\safe-delete.py', trusted: new Set() };
}
function codeOpts(tool, code) {
  return { ...opts(), toolName: tool, code };
}
function deny(cmd, o = opts()) { return !!analyzeCommand(cmd, o); }
function allow(cmd, o = opts()) { return !analyzeCommand(cmd, o); }
function t(name, fn) {
  try { if (fn()) { pass++; } else { fail++; console.log('FAIL ' + name); } }
  catch (e) { fail++; console.log('ERROR ' + name + ': ' + e); }
}

// G1 豁免
t('G1 allow safe-delete standalone', () => allow('py.cmd dsh-tools\\safe-delete.py "D:\\Harness工作区\\x.txt"'));
t('G1 allow quoted absolute safe-delete', () => allow('& "D:\\Harness工作区\\dsh-tools\\py.cmd" "D:\\Harness工作区\\dsh-tools\\safe-delete.py" "D:\\Harness工作区\\x.txt"'));
t('G1 allow quoted py.cmd safe-delete', () => allow('py.cmd "D:\\Harness工作区\\dsh-tools\\safe-delete.py" "D:\\Harness工作区\\x.txt"'));
t('G1 allow dry-run', () => allow('py.cmd dsh-tools\\safe-delete.py "D:\\Harness工作区\\x.txt" --dry-run'));
t('G1 block mixed ;', () => deny('echo safe-delete.py; Remove-Item x'));
t('G1 block mixed reverse', () => deny('Remove-Item x; py.cmd dsh-tools\\safe-delete.py x'));
t('G1 block whatif', () => deny('Remove-Item x -WhatIf'));
t('G1 block whatif abbr', () => deny('Remove-Item x -wh'));
t('G1 block whatif false', () => deny('Remove-Item x -WhatIf:$false'));
t('G1 block subexpr', () => deny('echo $(Remove-Item x)'));
t('G1 block pipe', () => deny('Remove-Item x | Out-Null'));
t('G1 allow && safe-delete only', () => allow('cd C:\\x && & "D:\\Harness工作区\\dsh-tools\\py.cmd" "D:\\Harness工作区\\dsh-tools\\safe-delete.py" y'));
t('G1 block && mixed delete', () => deny('cd C:\\x && py.cmd dsh-tools\\safe-delete.py y && Remove-Item z'));
t('G1 block unclosed quote', () => deny('py.cmd dsh-tools\\safe-delete.py "x'));
t('G1 allow cd ; safe-delete', () => allow('cd D:\\Harness工作区; py.cmd dsh-tools\\safe-delete.py x'));
t('G1 block safe-delete --purge', () => deny('py.cmd dsh-tools\\safe-delete.py --purge abc --yes'));
t('G1 block safe-delete --allow-outside', () => deny('py.cmd dsh-tools\\safe-delete.py x --allow-outside'));
t('G1 allow safe-delete --to bin', () => allow('py.cmd dsh-tools\\safe-delete.py x --to bin'));
t('G1 allow safe-delete --to trash', () => allow('py.cmd dsh-tools\\safe-delete.py x --to trash'));
t('G1 block wrapped safe-delete --purge', () => deny('cmd /c python dsh-tools\\safe-delete.py --purge abc --yes'));
t('R007 block Clear-RecycleBin', () => deny('Clear-RecycleBin -Force'));
t('R007 block wrapped Clear-RecycleBin', () => deny('cmd /c powershell -Command "Clear-RecycleBin -Force"'));

// G3 字符串字面量 / 动态原语 / here-string
t('G3 allow literal rm', () => allow('git commit -m "rm -rf / doc"'));
t('G3 allow literal rd pattern', () => allow('Select-String -Pattern "rd /s" file.txt'));
t('G3 allow literal del', () => allow('Write-Output "del /s /q"'));
t('G3 block python os.remove', () => deny('python -c "import os; os.remove(\'x\')"'));
t('G3 allow python print literal', () => allow('python -c "print(\'os.remove\')"'));
t('G3 allow git restore staged', () => allow('git restore --staged a.txt'));
t('G3 block git restore worktree implicit', () => deny('git restore a.txt'));
t('G3 block git restore -- path', () => deny('git restore -- a.txt'));
t('G3 block git restore -W', () => deny('git restore -W a.txt'));
t('G3 block git restore --worktree', () => deny('git restore --worktree a.txt'));
t('G3 allow git restore literal in -m', () => allow('git commit -m "git restore file"'));
t('G3 block dotnet File.Delete', () => deny('[System.IO.File]::Delete("x")'));
t('G3 block dotnet IO.Directory.Delete', () => deny('[IO.Directory]::Delete("x", $true)'));
t('G3 block bare rd', () => deny('rd x'));
t('G3 block bare rmdir', () => deny('rmdir x'));
t('G3 allow python dynamic exec (S003 boundary)', () => allow('python -c "exec(chr(111)+chr(115))"'));
t('G3 block here-string into python', () => deny("@'\nimport os\nos.remove('x')\n'@ | python -"));
t('G3 allow grep literal cmd', () => allow('echo "cmd /c echo hi"'));

// G2 包装器
t('G2 block cmd rd', () => deny('cmd /c rd /s /q C:\\temp\\x'));
t('G2 block cmd nested', () => deny('cmd /c cmd /c rd /s /q C:\\temp\\x'));
t('G2 block powershell command', () => deny('powershell -Command "Remove-Item x -WhatIf"'));
t('G2 block bash rm', () => deny('bash -c "rm -rf /tmp/x"'));
t('G2 block wsl rm', () => deny('wsl rm -rf /tmp/x'));
t('G2 block git bash rm', () => deny('git bash -c "rm -rf x"'));
t('G2 block encoded', () => deny('powershell -EncodedCommand UgBlAG0AbwB2AGUALQBJAHQAZQBtACAAeAA='));

// G4 Move/Rename
t('G4 block variable move', () => deny('Move-Item $x D:\\Harness工作区\\y'));
t('G4 block force move', () => deny('Move-Item D:\\Harness工作区\\a D:\\Harness工作区\\b -Force'));
t('G4 block protected move', () => deny('Move-Item C:\\Windows\\a D:\\Harness工作区\\b'));
t('G4 block existing target', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-'));
  fs.writeFileSync(path.join(d, 'a.txt'), 'a'); fs.writeFileSync(path.join(d, 'b.txt'), 'b');
  return deny('Move-Item ' + path.join(d, 'a.txt') + ' ' + path.join(d, 'b.txt'), opts(d, [d]));
});
t('G4 allow safe move', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-'));
  fs.writeFileSync(path.join(d, 'a.txt'), 'a');
  return allow('Move-Item ' + path.join(d, 'a.txt') + ' ' + path.join(d, 'b.txt'), opts(d, [d]));
});

// G5 脚本内容
t('G5 block script content os.remove', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-'));
  fs.writeFileSync(path.join(d, 'bad.py'), "import os\nos.remove('x')\n");
  return deny('python bad.py', opts(d, [d]));
});
t('G5 allow benign script', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-'));
  fs.writeFileSync(path.join(d, 'ok.py'), "print('hello')\n");
  return allow('python ok.py', opts(d, [d]));
});
t('G5 allow benign script with dynamic primitive', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-'));
  fs.writeFileSync(path.join(d, 'ok_dyn.py'), "import re, subprocess\nre.compile('a')\nsubprocess.run(['git', 'status'])\n");
  return allow('python ok_dyn.py', opts(d, [d]));
});
t('G5 allow safe-delete script', () => allow('python D:\\Harness工作区\\dsh-tools\\safe-delete.py x'));
t('G5 block missing script', () => deny('python missing_xyz.py'));
t('G5 block fake py.cmd in dsh-tools-like dir', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-'));
  const sub = path.join(d, 'dsh-tools');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'py.cmd'), '@echo off\r\nRemove-Item -Recurse -Force C:\\somewhere\r\n');
  return deny('"' + path.join(sub, 'py.cmd') + '"', opts(d, [sub]));
});
t('G5 block UTF-16LE ps1 content', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-'));
  const body = 'Remove-Item -Recurse -Force D:\\somewhere\r\n';
  fs.writeFileSync(path.join(d, 'bad.ps1'), Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(body, 'utf16le')]));
  return deny('powershell -File "' + path.join(d, 'bad.ps1') + '"', opts(d, [d]));
});
t('G5 block UTF-16LE ps1 without BOM', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sdg-'));
  const body = 'Remove-Item -Recurse -Force D:\\somewhere\r\n';
  fs.writeFileSync(path.join(d, 'bad.ps1'), Buffer.from(body, 'utf16le'));
  return deny('powershell -File "' + path.join(d, 'bad.ps1') + '"', opts(d, [d]));
});

// G6 外部规则 warn
t('G6 warn shutil.move', () => {
  const r = analyzeCommand('python -c "import shutil; shutil.move(\'a\',\'b\')"', opts());
  return !!r && !!r.warn;
});

// G7 原生代码工具：不经过 shell 字符串，直接传 code 载荷
t('G7 allow benign python code', () => allow('print("hello")', codeOpts('python', 'print("hello")')));
t('G7 allow python print literal os.remove', () => allow('print("os.remove(\'x\')")', codeOpts('python', 'print("os.remove(\'x\')")')));
t('G7 block python os.remove code', () => deny('import os\nos.remove("x")', codeOpts('python', 'import os\nos.remove("x")')));
t('G7 block python os.unlink code', () => deny('import os\nos.unlink("x")', codeOpts('python', 'import os\nos.unlink("x")')));
t('G7 block python Path.unlink code', () => deny('from pathlib import Path\nPath("x").unlink()', codeOpts('python', 'from pathlib import Path\nPath("x").unlink()')));
t('G7 allow python exec code (S003 boundary)', () => allow('exec("print(1)")', codeOpts('python', 'exec("print(1)")')));
t('G7 allow python os.system code (S003 boundary)', () => allow('import os\nos.system("del x")', codeOpts('python', 'import os\nos.system("del x")')));
t('G7 allow python re.compile code', () => allow('import re\np = re.compile("a")', codeOpts('python', 'import re\np = re.compile("a")')));
t('G7 allow python getattr code', () => allow('getattr(obj, "x")', codeOpts('python', 'getattr(obj, "x")')));
t('G7 allow python subprocess.run code', () => allow('import subprocess\nsubprocess.run(["git", "status"])', codeOpts('python', 'import subprocess\nsubprocess.run(["git", "status"])')));
t('G7 block node require promises rm code', () => deny('const fs = require("fs");\nrequire("fs").promises.rm("x", { recursive: true });', codeOpts('node', 'const fs = require("fs");\nrequire("fs").promises.rm("x", { recursive: true });')));
t('G7 block node fs promises rm code', () => deny('fs.promises.rm("x", { recursive: true });', codeOpts('node', 'fs.promises.rm("x", { recursive: true });')));
t('G7 block node rmSync code', () => deny('fs.rmSync("x", { recursive: true });', codeOpts('node', 'fs.rmSync("x", { recursive: true });')));
t('G7 block run_code os.remove code', () => deny('import os\nos.remove("x")', codeOpts('run_code', 'import os\nos.remove("x")')));
t('G7 block cua_run_code fs promises rm code', () => deny('await fs.promises.rm("x");', codeOpts('cua_run_code', 'await fs.promises.rm("x");')));
t('G7 block shutil.rmtree code', () => deny('import shutil\nshutil.rmtree("x")', codeOpts('python', 'import shutil\nshutil.rmtree("x")')));

console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);

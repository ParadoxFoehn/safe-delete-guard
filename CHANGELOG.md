# CHANGELOG

## 1.2.16 - 2026-12-15

### 收窄执行代码扫描：只拦直接删除原语，不再误伤动态执行

- **问题**：1.2.15 把 S003 动态执行原语接入了 `code` 载荷扫描，且 `checkExecutedCode()`/`scanScriptFile()` 只要遇到 `re.compile`、`getattr`、`subprocess.run`、`exec` 等动态执行形状就拒绝，正常的数据处理/测试代码也会被误伤。
- **修复**：删除 `findDynamicExec` 与 S003 拦截；`checkExecutedCode()` 和脚本内容扫描只保留 S001/S002 等直接删除原语匹配（`os.remove`、`os.unlink`、`Path.unlink`、`shutil.rmtree`、`rmSync`、`fs.promises.rm`、`require(...).promises.rm` 等）。`exec("os.remove(...)")` 这类动态拼接删除属“防顺手不防刻意”的声明边界，不再拦截。
- **测试**：`guard-matrix` 增加动态执行放行用例（`exec`、`os.system`、`re.compile`、`getattr`、`subprocess.run` 与脚本内动态原语），共 77 条全部通过；`replay-guard` 11/11、`safe-delete-regression` 9/9。
- **文档**：README、`docs/DESIGN.md` 移除 S003 与动态执行拦截表述；`tools/safe-delete.py` 无改动（仍为 1.2.14）。

## 1.2.15 - 2026-12-15

### 原生代码工具的 `code` 载荷不再漏扫单点删除

- **问题**：DSH 的 `python` / `node` / `run_code` 工具直接把源码放在 `code` 参数时，守卫此前只跑递归/整盘规则并扫描内联 `-c/-e` 与脚本文件；`os.remove`、`os.unlink`、`Path(...).unlink()`、`exec()`、`require('fs').promises.rm(...)` 等单点删除原语直接漏过。
- **修复**：`CODE_TOOLS` 增加 `cua_run_code`；`apply()` 把原生代码工具（`python`/`node`/`run_code`/`cua_run_code`）的 `exec.arguments.code` 作为执行代码交给 `analyzeCommand(..., { code })`，在入口用 `checkExecutedCode()` 扫描（不依赖 shell 字符串里的 `-c/-e` 形态）。命中 S001（Python 直接删文件/目录）、S002（Node fs 直接删）、S003（动态执行原语）即拒绝并写日志；`blockFlatDeletes` 只影响 shell 单点表，不关闭 `code` 载荷扫描。
- **Node 规则补齐**：S002 补 `require(...).promises.rm/unlink/rmdir`、`require(...).rm/unlink/rmdir` 与通用 `.promises.rm/unlink/rmdir`（覆盖 `require('fs').promises.rm` 这类剥离字符串字面量后的写法）；动态执行原语增加 `os.system` / `os.popen`。
- **测试**：`test/guard-matrix.mjs` 新增 G7 原生代码工具组 13 条（`python` / `node` / `run_code` / `cua_run_code` 的允许/拦截用例，含 `os.remove`、`os.unlink`、`Path.unlink`、`exec`、`os.system`、`require('fs').promises.rm`、`fs.promises.rm`、`rmSync`、`shutil.rmtree`），总计 73/73；`replay-guard` 11/11、`safe-delete-regression` 9/9、`strip-payloads`/`normalize-path` 全过、`py_compile` 通过。另用 mock `ctx.tools.guard` 验证 `apply()` 确实把 `arguments.code` 接入分析。
- **文档**：README 拦截清单与自测基线、`docs/DESIGN.md` 同步；`tools/safe-delete.py` 无改动（仍为 1.2.14）。

## 1.2.14 - 2026-12-15

### 补齐三处边界：自定义隔离区、purge IO 失败、`--to bin`

- **`--trash-dir` journal-only 可见**：`_read_index(extra_roots)` 接收调用方显式隔离区，
  `--list` / `--restore` / `--restore-all` / `--purge` / `--purge-older-than` 都会把
  `args.trash_dir` 传给扫描，移动失败留下的 `journal.json` 条目不再只在设置
  `SAFE_DELETE_TRASH` 时可见。
- **`--purge` IO 失败结构化**：预检（id 存在/保护级别/`--confirm-protected`）仍在删除前一次完成；
  执行中遇到占用/权限等 IO 失败时，不再抛出半截状态，而是返回 `ok:false`，并给出
  `deleted`（已成功删除）、`failed`（失败条目）、`remaining`（剩余未删 id）与
  `error.code=purge_io_failed`；已完成条目记录墓碑，失败条目保留可复查/可重试。
- **守卫放行 `--to bin`**：删除 P006 拦截；`safe-delete.py <路径> --to bin` 显式调用不再被守卫拒绝，
  系统回收站仍由 `Clear-RecycleBin` 规则 R007 保护（模型不能自行清空）。
- **测试**：`guard-matrix` 增至 60 条（`--to bin` 放行 + `Clear-RecycleBin` 直拦/包装拦），
  `safe-delete-regression` 增至 9 项（自定义 `--trash-dir` journal-only、purge IO 失败结构化）；
  `replay-guard` 11/11、`strip-payloads`/`normalize-path` 全过、`py_compile` 通过。

## 1.2.13 - 2026-12-15

### 修掉「部分执行 / 自动清理绕过 / 守卫豁免过宽」

- **P0-1 --purge 预检**：`--purge` 多个 id 先校验全部 id 存在、全部通过保护级别检查，
  任一不满足即返回错误且一条都不删；不存在的 id 不再被静默忽略。
  `--purge-older-than` 同样做保护预检。
- **P0-2 软保护不受自动清理影响**：`_auto_purge()` 与 `_make_room()` 跳过
  `protectedOrigin` 条目；软保护记录只能人工 `--purge ... --confirm-protected`。
- **P1-1 守卫不再豁免危险参数**：`safe-delete.py` 的可逆通道豁免只给真正可逆的调用；
  `--purge`/`--purge-older-than`（P004）、`--allow-outside`（P005）、`--to bin`（P006）
  一律拒绝；混合命令不再整串豁免。
- **P1-2 去掉按路径/文件名信任**：删除 `TOOL_WRAPPERS` 免检逻辑，`py.cmd` 等包装脚本
  无论放在哪个目录都按内容扫描。
- **P1-3 脚本编码**：脚本按 BOM / UTF-16LE / UTF-16BE / UTF-32 / NUL 启发式解码后再扫描；
  无法确认编码或解码失败时 fail-closed（S005/S000），不再只按 UTF-8 读。
- **P1-4 glob `**`**：`--glob` 展开后丢弃被祖先目录覆盖的子项（如 `tree/**` 只登记
  `tree`），避免先移父再移子导致 `move_failed` 与残留 journal。
- **P2 还原/冲突/journal**：
  - 原路还原冲突也会自动改名（`.restored-时间戳`，再撞追加 `-2`），与 `--to` 还原一致；
  - `--restore --to <目录>` 校验目标必须在允许根内（可用 `--allow`/`--allow-outside` 临时放行）；
  - 移动失败留下的 journal-only 条目可被 `--list`（标记「仅 journal」）看到并恢复；
  - `insideAllowed` 的 extraDirs 统一规范化前导反斜杠后比较。
- **测试**：新增 `test/safe-delete-regression.py`（7 项隔离回归，不碰真实索引）；
  `guard-matrix` 58/58、`replay-guard` 11/11、`strip-payloads`/`normalize-path` 全过、
  `py_compile` 通过。

## 1.2.12 - 2026-12-14

### 补漏与日常顺手度

- **R020**：修复 `[System.IO.File]::Delete` / `[System.IO.Directory]::Delete` 因前导 `\b` 失效的问题，
  同时支持 `[IO.File]` / `[IO.Directory]` 简写。
- **单点命令**：补拦裸 `rd` / `rmdir`（F007）；`git restore` 改细判——只有 `--staged` / `-S`
  且不带 `--worktree` / `-W` 时放行，其余恢复工作区文件的用法（`git restore file`、`git restore --`、
  `-W`、`--worktree`）拦截；`git commit -m` 等数据位里的字面量仍放行。
- **路径词法**：双引号内的 Windows 路径保留反斜杠（`& "…\py.cmd" "…\safe-delete.py"`、
  `py.cmd "…\safe-delete.py"` 都能正确识别为可逆通道）；`safe-delete.py` 命令引号不闭合时 fail-closed。
- **文案**：删除拦截改成一步式默认 `safe-delete.py "<路径>"`（默认只进隔离区可还原），
  多目标/`--glob`、`--dry-run` 与真删仅作补充；`safe-delete.py` 白名单外拒绝补 `--allow "<目录>"` 提示。
- **测试**：`test/guard-matrix.mjs` 50/50 通过（新增引号路径、`.NET Delete`、`git restore`、裸 `rd/rmdir`
  与混合链用例）。
- **发布与文档**：README / `docs/DESIGN.md` 按 v1.2.12 全量重写并经 35B 审阅修正；测试题与 122B 作答
  归档进 `docs/`；`package.json files` 加入 `test/**`，安装包可直接运行测试。
- **审阅加固**：`safe-delete.py` 可逆通道与信任脚本改为精确路径匹配（去掉 `\dsh-tools\safe-delete.py`
  后缀匹配的绕过面）；面板 API 同时校验 Host 头与 socket 来源地址。

## 1.2.11 - 2026-12-14

### 守卫（index.js）重构

- **G1**：`safe-delete.py` 豁免改为单条 standalone 命令校验（`; & | && ||`、引号不闭合、
  `-WhatIf` 等一律不再整串放行）；移除 `-WhatIf` 豁免。
- **G2**：`cmd /c|/k`、`powershell -Command/-EncodedCommand`、`bash/sh -c`、`git bash -c`、
  `wsl` 等包装器展开内层命令后再分析；嵌套超过 2 层或解析失败 fail-closed。
- **G3**：命令位/数据位解析补洞（here-string 流向执行器、管道到执行器、`-c/-e` 内联代码、
  引号内字面量不误拦、数据占位不再被规则命中）。
- **G4**：`Move-Item`/`Rename-Item` 改为静态可证明才放行（同允许根、目标不存在、无 Force/Recurse/
  通配/变量、不触碰保护路径、父目录无重解析）；`mv`、`robocopy /MOV` 仍拒。
- **G5**：脚本落点与可信边界对齐：不再按文件名/所在目录放行，统一读脚本内容扫描；
  `TOOL_WRAPPERS` 仍需路径解析，支持 PATH 查找；`trustedScripts` 仅白名单脚本内容豁免。
- **G6**：补齐漏网删除/移动/动态执行语法（含 `remove-itemproperty` warn 等），规则外置
  `rules/*.json`（坏规则单条跳过，默认规则仍随包）。
- **G7**：审计日志补 `ruleId`、`severity`、`blockId`；新增 `test/replay-guard.mjs` 离线重放
  （脱敏 fixture）与 `test/audit-after-block.mjs` 被拦后 5 分钟删除调用统计脚本。

### 安全删除工具（tools/safe-delete.py）

- **C1**：`文档` / `知识库` / `Memory` 改软保护：子项需 `--confirm-protected`，只能进隔离区，
  禁止进系统回收站；目录本身和硬保护仍永远拒。
- **C2**：新增 `--glob`（支持 `*`/`?`/`**`，先预检，无匹配报 `glob_empty`）、`--best-effort`
  （跳过不合规项继续，结果进 `results[]`，保留旧字段）；
- **C3**：多盘批量按卷分组，跨盘中途失败保留已完成 entries 并返回部分结果（`results[]` 标出未执行项）；
- **C4**：白名单配置化：`$DSH_HOME\safe-delete.json`（`extraRoots`/`trustedScripts`/`trash`/
  `retentionDays`/`lowFreeGb`/`lowPercent`），校验失败整份忽略并提示；优先级
  命令行 > 环境变量 > 配置文件 > 默认；`--show-cfg` 显示来源优先级。
- **C6**：`--list` 人类可读表格、`--open` 打开隔离区、`--restore <id> --to <dir>`、`--restore-all`
  （支持 `--session`，需 `--yes`）、冲突自动改名 `.restored-时间戳`、`--purge` 支持多个 id（全部
  校验后才删）；`--list`/`--restore` 等 JSON 保持机读。
- **C7**：新增 `--unlink-link`：symlink/junction 只删链接本体，不跟随目标；Windows junction 实测通过
  （目标文件仍在、链接已删）。
- **C8**：manifest 增 `note`/`toolVersion`/`protectedOrigin`；`--dry-run` 回显 note；
  `_do_trash` 移动前落 journal（逐步更新），失败按逆序回滚并返回已完成/已回滚/残留项。
- **C5 保留期与自动清理**：按用户确认保持现状（默认 7 天、回收前顺手清理），未改动。

### 测试

- `test/guard-matrix.mjs` 37/37 通过；`test/replay-guard.mjs` fixture 11/11 通过；
  `node --check index.js`、`py_compile` 通过；safe-delete CLI 实测 dry-run/glob/软保护/restore/
  purge/跨盘部分失败 journal/`--unlink-link` junction 均通过。

## 1.2.10 - 2026-12-13

### 修复（版本分叉核查后合并：运行副本丢了 1.2.5 的墓碑）

`dsh-tools\safe-delete.py`（实际在跑的那份）在 2026-12-09 07:23 被整份重写，只带上了
`--list` 序号 / `--restore 1|last` / `--allow-tool-scratch`，而 1.2.5 的墓碑整块掉了：
`--purge` 和自动清理都不再写 `gone.jsonl`，`--restore` 对被永久删除的条目报
`no_such_id`「找不到这条回收记录」——把「已经没了」说成「没这条」，审计线索也丢了。

现在按本目录 `tools/safe-delete.py`（1.2.5 之后未再改动的那份）合并：

- `GONE` / `_mark_gone()` / `_gone_map()` 三个定义；
- 三个写入点：`_make_room`（空间不足自动清理）、`_auto_purge`（超保留期）、手动 `--purge`；
- `--list` 尾部「另有 N 条已被永久删除（自动清理 / --purge），还原不了；明细在 …\gone.jsonl」，
  JSON 输出多一个 `gone` 字段；
- `--restore` 两条明确失败：命中墓碑 → `gone_permanently`（带删除时间与原因）；
  记录还在但目录没了 → `restore_unavailable`（旧版在这里返回 `ok:true` / 0 项，看着像成功）；
- `--show-cfg` 新增「墓碑：<路径>」一行。

12-09 运行副本独有的改动（`--list` 序号、`--restore 1|last`、`--allow-tool-scratch`）全部保留，没有回退。

### 实测（2026-12-13 23:52–23:53，本机）

- 回收 → 还原：`ok: true`，文件原样回来。
- 回收 → `--purge --yes` → 还原：`gone_permanently`「这条已于 2026-12-13T23:52:45 被永久删除（手动 --purge），取不回来了」。
- `--list` 尾部：「另有 2 条已被永久删除（自动清理 / --purge），还原不了；明细在 …\gone.jsonl」。
- 记录还在、回收目录被移走 → 还原：`restore_unavailable`。
- `py_compile` 通过；本目录 `tools/safe-delete.py` 与 `dsh-tools/safe-delete.py` SHA256 一致
  （`110A3DC06223698D…`，44,838 B）。

### 顺带修掉的分叉残留（可移植性）

- 12-09 重写时把提示语写死成 `py.cmd dsh-tools\safe-delete.py`，别人拿去用会照抄失败。
  现在恢复 `_launch()` 并做了自适应：旁边有同名 `.cmd` 用它；脚本在 `dsh-tools\` 且同目录有
  `py.cmd` → `py.cmd dsh-tools\safe-delete.py`（本机提示不变）；其余 → `python safe-delete.py`。
  头部用法示例也改回可移植写法，另加一句「在 DSH 工作区里通常写成 py.cmd dsh-tools\...」。

### 说明

仓库 `tools/safe-delete.py` 从 1.2.6 起就没再更新过，12-09 的改动只发生在运行副本里；
这次把运行副本合并墓碑后的版本同步回仓库，两份重新一致。

## 1.2.9 - 2026-12-09

### 新增（用户定：脚本固定放工作区会话目录）

- **脚本落点检查**：`write` / `edit` / `apply_patch` 等写文件工具写**脚本扩展名**
  （`.py/.ps1/.cmd/.bat/.sh/.js/.mjs/.cjs/.vbs/.rb/.pl`）时，只允许落在：
  会话临时目录（`会话\<会话>\临时\`）、`dsh-tools\`、`dsh-plugins\`（项目代码）、技能脚本目录，
  以及配置项 `allowScriptDirs` 列出的绝对路径。
  写在 `C:\` 临时目录、桌面、工作区根、`文档\` 等位置会被拒并提示正确落点。
  背景：2026-12-09 误删事故的脚本就散落在非规整位置；固定落点 + 删除拦截一起收口。
- 新增配置：`workspaceRoot`（默认 `D:\Harness工作区`）、`allowScriptDirs`（默认 `[]`）。

### 实测

- E2E 11/11（新增 H：C 盘临时目录脚本拒；I：会话临时目录放行；J：工作区根脚本拒；K：普通文档不受限）；
  单测 `normalize-path`、`strip-payloads` 全部通过。

## 1.2.8 - 2026-12-09

### 修复（1.2.7 上线后实测暴露）

- **cd 前缀 + 相对路径的脚本绕过**：`cd '<目录>'; py.cmd '相对\脚本.py'` 这种常见写法没有 `workdir` 参数，
  1.2.7 只按客户端进程 CWD 解析，找不到脚本就静默放行。新增 `cdBases()`：从命令里抓
  `cd / pushd / Set-Location` 的目标目录作为解析基准，再找不到才退回进程 CWD。
  现场探针（`会话\…\临时\probe_wrapped.py`，含 `os.remove`）在 1.2.7 上被放过，1.2.8 代码上被拒。

### 实测

- E2E 从外部 CWD（`C:\`）跑：7/7（新增 G：cd 到脚本目录 + 裸文件名 + 含删除应拒）；
  单测 `normalize-path`、`strip-payloads` 全部通过。

## 1.2.7 - 2026-12-09

### 修复（2026-12-09 误删 35 个 md 事故复盘）

- **`py.cmd` / `python` 包住的脚本不再整段免检**：原来 `TOOL_WRAPPERS` 里见到 `py.cmd` 就当"可信工具"跳过，
  脚本内容从没被看过。事故脚本 `rm_stray.py` 用 `glob + os.remove` 删掉了 `文档\` 下 35 个文件、绕过回收站。
  现在（`wrappedScriptViolation`）：被包住的 `.py/.js/.mjs` 若**不在工具目录**，执行前读内容；
  命中 `os.remove / os.unlink / shutil.rmtree / Path.unlink / fs.rm(Sync) / fs.unlink` 且
  没有 `safe-delete.py / send2trash / --dry-run / --whatif / 回收站` 字样 → 拒绝并给可逆替代命令。
  工具目录内的脚本仍按原约定信任（它们自己就该走 safe-delete）。
- **相对路径误杀**：没有 workdir 时 `.\\dsh-tools\\backup-core.cmd` 拼出来的路径缺前导 `\`，
  被误判成"非工具目录的脚本"。新增 `insideAllowed()` 统一判断（`probe = '\\' + norm`）。
- **`python` / `node` 工具也检查单点删除**（`codeFlatDeletes`，默认 true）：
  之前只有 shell 工具查 `FLAT`（del/rm/os.remove），代码类工具只查递归删除，等于漏一半。
- **内联代码删除**（`blockInlineDeletes`，默认 true）：`py.cmd -c "import os; os.remove(...)"` 这种
  不落脚本文件、直接执行的删除，命令里出现解释器 `-c/-e` 且带 `DELETE_IN_SOURCE` 模式即拒。
- **here-string 假阳性**：`@'...'@` / `@"..."@` 里的文本是数据不是命令，先剥离再查，
  `Write-Output @'... py.cmd xxx.py ...'@` 不再被误拦。

### 配置新增

- `scanWrappedScripts`（默认 true）：关掉则退回旧行为（只查 `.cmd/.bat/.ps1`）。
- `codeFlatDeletes`（默认 true）：`python`/`node` 工具是否也查单点删除。
- `blockInlineDeletes`（默认 true）：是否拦「内联代码里直接删文件」（`python -c` / `node -e`）。

> 注：`codeFlatDeletes` 在 1.2.11 起已移除——代码工具当时只匹配递归/整盘规则并扫描内联与脚本内容，
> 不再查单点 FLAT 删除；`blockFlatDeletes` 只影响 shell 工具。1.2.15 起原生代码工具的 `code` 载荷
> 另走 S001/S002/S003 执行代码扫描（见本文件顶部）。

### 实测

- 单测 `test_guard.mjs`：12/12 通过；E2E `test_guard_e2e.mjs`：6/6 通过
  （日志脚本放行、事故形态拒绝、工具目录放行、here-string 数据放行、`py.cmd -c` 删除拒绝、`-c print` 放行）。
- 已知边界没变：只读命令行字符串 + 被包脚本内容；动态生成、网络下载后执行的代码仍看不见。

## 1.2.6 - 2026-11-07

### 变更

- **`.dsh`（DSH_HOME）不再整棵受保护**（用户 2026-11-07 定）：
  理由两道保险都在——① 移动/改名由本插件 `index.js` 单独拦（`Move-Item`/`Rename-Item`/`mv` 一律拒）；
  ② 删除仍是"同盘改名进隔离区"，可 `--restore` 还原。
- **只保留两处硬保护**：`%USERPROFILE%\.dsh\rules`（规则正本）与 `.dsh\storages`（客户端存储）。
- 拒绝提示语同步改成「系统目录 / 工具目录 / **规则与客户端存储** 一律不可删」。

### 实测

- `.dsh\workflows\学习工作流.md` → 回收成功，隔离区可还原（`--restore 20261107-200534-6908`）
- `.dsh\rules` / `.dsh\storages` → 仍拒绝

### 注意

- **运行中的副本是 `D:\Harness工作区\dsh-tools\safe-delete.py`**（插件 `index.js` 只把它当"可逆命令前缀"识别）。
  本仓 `tools/safe-delete.py` 是源码副本；两份**长期存在差异**（运行时那份多 `--allow-dsh` / `--allow-tool-scratch` / `--show-cfg`），
  改保护逻辑时**两份都要改**，否则改了不生效（本次就踩了：先改了本仓，`--dry-run` 仍报旧提示）。

## 1.2.5 - 2026-11-04

### 修复

- **被永久删除的条目不再"看着还能还原"**（B 站评论指出，实测比这更糟）：
  以前自动清理（盘满 / 超保留期）或 `--purge` 之后，索引里的记录还在，
  `--restore <id>` 会走一遍"dest 不存在 → continue"然后**静默返回 `ok:true` / 0 项**——
  看起来像还原成功了。现在：
  - 三处永久删除（`_make_room`、保留期清理、手动 `--purge`）都会写一条墓碑
    `%LOCALAPPDATA%\dsh-safe-delete\gone.jsonl`（含时间与原因）；
  - `--restore` 命中墓碑 → 明确报 `gone_permanently`：「这条已于 X 被永久删除（原因），取不回来了」；
  - 记录还在但目录没了 → 报 `restore_unavailable`，不再假成功；
  - `--list` 末尾多一行「另有 N 条已被永久删除」，JSON 里给 `gone` 数组。

### 测试

- 造一条回收 → 删目录 → 还原：报 `restore_unavailable`（旧版返回 ok:true）
- 回收 → `--purge` → 还原：报 `gone_permanently` + 时间 + 原因
- 把目录移走再放回：放回后正常还原，说明判定按"目录是否还在"，不是按记录

## 1.2.4 - 2026-11-02

### 修复

- **数据载荷被当成命令扫**（今天两次误拦的根因）：`-Body` / `--message` / `-d` / `echo`
  等旗标后面的引号段落是**内容不是命令**，现在按「命令位」解析后再匹配规则。
  实测动机：一条 B 站回复正文里出现删除命令的字面量，被自己插件拦住发不出去。
  新增单元测试 `test/strip-payloads.cjs`（8 例，含 JSON 转义与 `bash -c` 真命令）。
  注意边界：`-c` / `-Command` / `bash -c` 后面的内容**照扫**，不会因为这条修复漏拦。
- **脚本路径只认反斜杠**：`D:/x/dsh-tools/a.ps1`、MSYS 风格 `/d/x/dsh-tools/a.ps1`
  会被判「非工具目录」。新增 `normalizeScriptPath()`：MSYS 前缀还原、斜杠归一、
  重复分隔符折叠，**UNC `\\\\server` 前缀单独保住**（否则会被折成 `\server`）。
  测试 `test/normalize-path.cjs`（8 例）。
- **终端工具的 `args.text` 载荷没被扫**：有些宿主把命令放在 `text` 字段，原来只看
  `command/code/script/cmd`，等于漏拦。
- **悬浮球会跑到视口外**（换窗口尺寸/重启后"消失"）：读回坐标时夹进视口，
  并补 `resize` 监听把位置收回并写回 `localStorage`；拖动夹取改用同一常量 `FAB`。
- **提示里的启动方式写死**：改为按 `sys.argv[0]` 推（`.py` 直跑显示 `safe-delete.py`，
  同级有 `.cmd` 则显示 `.cmd`），不再假设使用者装了 `py.cmd`。

## 1.2.3 - 2026-11-01

### 修复

- **仓库里的 `tools/safe-delete.py` 缺 `import shutil`**：`_make_room()`（目标盘快满时腾空间）
  会走到 `_free_bytes()` → `shutil.disk_usage()`，触发 `NameError` 而不是给出可读错误。
  平时用不出来，一旦盘满就崩在这里。工作区正本一直是好的，是发布版落后于本地。
- **其它 harness 的 shell 工具名不认**（`ops_bash` / `terminal_send` 等）：
  原实现只认 `pwsh/bash/shell/powershell`，名字不认识就 `return undefined`——
  **等于换台机器就整机不设防**。现在补齐常见工具名，并加一层正则兜底
  （名字含 shell / bash / zsh / terminal / cmd / exec 一律按 shell 处理），
  从 fail-open 改为 fail-closed。

### 改进

- 运行期提示不再硬编码 `py.cmd dsh-tools\safe-delete.py`（别人机器上没有），
  改为 `safe-delete.py --restore <id>`；用法头部仍注明 DSH 里的常见写法。

## 1.2.2 - 2026-10-30

### 修复

- **「删除」不再会静默失败**：条目删不掉时（文件被占用、权限不足、路径过长），
  原来的 `catch {}` 把异常吞了——目录和 `manifest.json` 都还留在磁盘上，
  而清单是按磁盘扫出来的，于是**条目继续出现在可还原列表里，界面却显示“已删除”**。
  现在会逐条收集失败原因并返回 `failed: [{ dir, error }]`，`ok` 只在全部删净时才为 true。
- 界面提示改为 **「已删除 N 条，M 条没删掉（文件可能正被占用）」**，不再假报成功。
- 顺带修正：统计“释放空间”时只累计**真正删成功**的条目（原先把失败的也算进去了）。

## 1.2.1 - 2026-10-30

维护版，无行为变更，可直接覆盖升级。

- 插件更名为**「安全删除与文件回收站」**，与它实际做的事对齐（原来只叫删除守卫）。
- 移除一个已无调用的辅助函数。

## 1.2.0 - 2026-10-29

这一版把回收站从"一个目录"做成了**能用的面板**。

### 新增：回收站面板

- **右上角悬浮球**：点击开窗，窗口可拖动，位置会被记住。
- **两级分组**：窗口内左右栏，一级按**会话**、二级按**第 N 轮**，一眼看出是哪次对话删的东西。
- **每行标注保留期**：直接写"预计 N 日后自动删除"，不用自己算。
- **逐条删除**：每行一个「删除」胶囊，点击弹二次确认，不会误删。
- **⚙ 设置页**：隔离区位置下拉选择、保留天数、说明。
- **位置迁移**：改隔离区位置时，当场把旧目录的文件搬过去，带实时进度。
- **低磁盘保护**：空间不足时悬浮球变红并周期告警；盘满时按放入时间**先清最旧**的条目。
- **禁止落到 C 盘**：隔离区设到 C 盘会被忽略，避免把系统盘写满。

### 新增：工具侧

- 隔离区按 `<会话>/<第N轮>/<时间戳>/` 落盘，还原时目录层级一目了然。
- `_session_label()` 从投影缓存取会话名/轮次，并用 `openTurnStartSeq` 对照 `turnOutline`，
  修正"缓存滞后一轮、分组错位"的问题。
- `_make_room()`：盘满时按放入时间清最旧，给新条目腾地方。

### 修复

- **路由全 404**：`ctx.get('webServer')` 拿不到服务 → 改为写进 `inject`。
- **空目录残留**：Node 22 下 `rmSync` 不带 `recursive` 删目录会报 `ERR_FS_EISDIR`，
  异常又被 catch 吞掉 → 改用 `rmdirSync` + 自底向上剪枝。
- **悬浮球点不动**：顶栏把它压住了 → z-index 拉满 + 文档级捕获阶段指针监听。
- **窗口纯白不跟主题**：overlay 子树拿不到主题令牌 → 运行时读计算样式 + 明暗兜底。

## 1.0.1 - 2026-10-29

- 隔离区不再设为隐藏目录（老目录在下次写入时顺手取消隐藏）。
- 新增保留期：`--retention-days` / `SAFE_DELETE_RETENTION_DAYS`（默认 7 天，0 = 不自动清）。
  每次**回收前**清一次超期条目；`--restore` / `--purge` / `--list` 不触发，避免"想还原的被先清掉"。
- 隔离区目录与保留期可配置。

## 1.0.0

- 首个版本：危险删除命令在**执行前**被拦截并给出替代写法；
  删除走可逆工具 `safe-delete.py`，文件进同盘隔离区，可用 `--restore` 还原。

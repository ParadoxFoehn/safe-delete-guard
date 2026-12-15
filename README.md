# 安全删除与文件回收站（safe-delete-guard）· v1.2.16

给 DeepSeek Harness（DSH）用的 Host 插件：**在执行前拦截永久删除命令，把删除引到可逆的安全删除工具**；同时提供按「会话 / 第 N 轮」分组的回收站面板、保留期与磁盘保护。

> 仓库：<https://github.com/ParadoxFoehn/safe-delete-guard> · 核心理念：不是让 AI 更聪明，而是让「删错了」这件事有退路，也让「安全地删」这条路好走。

## 维护

- **谁改**：本插件我改过就归我维护；升级前先备份，改动写进 `CHANGELOG.md` 与提交说明。
- **同步与记录**：接口、配置、命令或行为变了，当天改本文件；行为异常先跑 `plugin-injection-audit`。
- **测试**：任何守卫规则、路径解析、放行逻辑改动，必须补 `test/guard-matrix.mjs` 或重放用例并跑全量自测。

## 索引

| 要什么 | 去哪 |
| --- | --- |
| 入口说明（本文件） | `README.md` |
| 设计取舍与边界 | `docs/DESIGN.md` |
| 变更历史 | `CHANGELOG.md` |
| 单元测试 | `test/guard-matrix.mjs`、`test/replay-guard.mjs`、`test/strip-payloads.cjs`、`test/normalize-path.cjs`、`test/safe-delete-regression.py` |
| 被拦后行为审计 | `test/audit-after-block.mjs` |
| 外部规则 | `rules/rules.json`（`rules/*.json` 均可） |
| 可逆删除实现 | `tools/safe-delete.py` |
| 配套测试题 | `docs/安全删除工具v1.2.11测试题_2026-12-14.md` |
| 测试题答案与 122B 作答 | `docs/安全删除工具v1.2.11测试题答案与122B作答_2026-12-14.md` |

## 设计原则

> 每条都是踩出来的，不是想出来的。2026-12-14 用户定下总方向：**堵住误删可能的同时，让安全删除这条路好走、不妨碍日常工作**。

### 1. 安全是底线，顺手是要求（2026-12-14 修订）

旧的「误拦比漏拦更致命」只说了一半。完整目标有两个：

- **不放过真正的删除**：命中「真的能执行删除」的位置就拦；
- **不拿误报当安全感**：误拦会让人绕开工具，等于没装；能放行的正常操作要放行，拒绝文案必须给一步到位的替代命令。

边界要落细：数据位（`git commit -m`、`Select-String -Pattern`、`echo`）不拦；执行位/代码位照扫；可逆通道单条独立放行，混进其它删除命令仍拦。

### 2. 判据放在「命令位 / 执行位」，不放在整串文本

```
Remove-Item -Recurse D:\x                  ← 命令位：要拦
Select-String -Pattern "rd /s" D:\a.txt     ← 数据位：不拦
python -c "import os; os.remove('x')"       ← 代码执行位：要拦
@'...os.remove("x")...'@ | python -         ← here-string 流向执行器：按执行代码扫
```

实现上先做位置分类与词法解析（旗标 → 数据 / 执行），再展开包装器、扫描脚本内容，最后匹配规则。

### 3. 路径先归一，再比较

Windows 上同一个路径有很多写法：反斜杠、正斜杠、MSYS `/d/...`、重复分隔符。用字面量比较等于只支持作者自己的机器。先归一（`normalizeScriptPath()`），并保住 UNC `\\server\share` 前缀。

### 4. 识别不了时按最坏情况处理（fail-closed）

工具名不认识就放行，等于换个宿主就整机不设防。认识的工具名之外，名字含 `shell/bash/zsh/terminal/cmd/exec` 一律按 shell 处理；包装器解析失败、引号不闭合、脚本读不到/太大、嵌套超过 2 层，都拒绝并说明原因。

### 5. 拦下来必须给可执行的替代方案

每条拒绝都带「那该怎么做」。默认推荐一步：

```
py.cmd dsh-tools\safe-delete.py "<路径>"
```

默认只进隔离区、可 `--restore` 还原；多目标/`--glob`、`--dry-run`、真删 `--purge` 只作补充。提示文案不能写死作者本机路径之外的假设，启动方式按调用环境自适应。

### 6. 有测试才算修好

规则与路径改动一律配可复跑的用例，先写「不该拦」的用例，再写「该拦」。当前基线：`guard-matrix` 77/77、`replay-guard` 11/11、`safe-delete-regression` 9/9、`strip-payloads`/`normalize-path` 全过、`py_compile` 通过。

### 7. 脚本内容扫描要有边界

不再凭脚本所在目录/文件名信任：执行前读内容，扫直接删除原语（`os.remove`、`shutil.rmtree`、`fs.rmSync`、`fs.rm`、`rmSync`、`rimraf` 等），并扫描脚本里的 shell/cmd/PowerShell 删除动词；只放行 `safe-delete.json` 的 `trustedScripts` 白名单与安全的 `safe-delete.py` 本体。动态执行原语（`exec`、`eval`、`re.compile`、`getattr`、`subprocess` 等）不再参与代码内容拦截，属于“防顺手不防刻意”的声明边界。脚本按 BOM/UTF-16LE/BE/UTF-32 解码后再扫描，无法确认编码或解码失败也拒绝；脚本太大（>2MB）或读不到，拒绝。

## 这是什么

两件事：

1. **在执行前拦下永久删除**：递归/整盘删除、单点删除、可被当成删除的移动/恢复、脚本与内联代码里的删除、shell 包装器里的删除；
2. **把删除变成可回收**：配套 `tools/safe-delete.py` 同盘改名进隔离区，按「会话 / 第 N 轮」分组；右上角悬浮球面板可查看、还原、清空、迁移与设置保留期。

## 为什么会有它

一个真实事故：DSH 用 `cmd /c rd /s /q` 清 `__pycache__`，引号转义把参数塌成了盘根，递归删掉整个 D 盘；`rd /s /q` 不进回收站，SSD 又立即 TRIM，数据恢复工具读到的是空白。

复盘下来，问题不在「模型会不会犯错」（一定会），而在：

1. **命令目标是展开后才确定的**——写的时候没人看见展开后的样子；
2. **删除不可逆**——没有回收站、没有快照；
3. **没有任何一层在执行前看一眼**——工具只在被调用时生效，绕过它的命令畅通无阻。

本插件补第 3 条，`safe-delete.py` 补第 2 条。

## 它做什么 / 不做什么

| | |
|---|---|
| 做 | 在 `tools.guard`（同步、执行前）检查 shell / 代码执行工具的命令字符串与脚本内容，命中破坏性删除就拒绝 |
| 做 | 拒绝消息里给出一步式可逆删除替代命令 |
| 做 | 包装器展开：`cmd /c|/k`、`powershell -Command/-EncodedCommand`、`bash/sh -c`、`git bash -c`、`wsl` 递归分析；嵌套 >2 层失败即拒 |
| 做 | 命令位/数据位区分：数据载荷剥离；here-string 流向执行器时按代码扫描；`-c/-e` 内联代码扫描；原生代码工具（`python`/`node`/`run_code`/`cua_run_code`）直接传 `code` 源码时，按执行代码扫描直接删除原语（S001/S002） |
| 做 | 脚本内容扫描（`.py/.js/.mjs/.cjs/.ps1/.cmd/.bat/.sh`），支持 `trustedScripts` 白名单 |
| 做 | 安全 Move/Rename 放行：同允许根、目标不存在、静态路径、无 Force/Recurse/通配/变量、不触碰保护路径、无重解析 |
| 做 | 删除进同盘隔离区，`--restore` 还原，`--glob` 批量，`--best-effort` 部分继续，多盘分卷处理，`--unlink-link` 仅删链接 |
| 做 | 回收站面板、保留期倒计时、磁盘保护、位置迁移 |
| 做 | 每次拦截写审计日志 `guard.jsonl`，带 ruleId/severity/blockId |
| 不做 | 不替代沙箱。它靠词法/字符串规则，只防「顺手」，防不住「刻意」 |
| 不做 | 不跨 profile 生效：装在哪套 profile 就只管哪套 |
| 不做 | 不做动态代码的完全语义分析（网络下载、拼接运行等仍看不见）；边界见 `docs/DESIGN.md` |

## 安装与更新

前提：DSH 客户端 + 允许运行 `plugin_manager`（需要完全访问权限）。

```text
plugin_manager install_bundle target <这个仓库的绝对路径>
```

装完立即生效（`application: applied`），不用重启。改 `index.js` 想即时生效：

```text
plugin_manager set_bundle target @local/safe-delete-guard enabled:false
plugin_manager set_bundle target @local/safe-delete-guard enabled:true
```

卸载：

```text
plugin_manager remove_bundle @local/safe-delete-guard
```

> 卸载后没有任何拦截。桌面端与 Web 端是两套 profile，要分别安装或绑定。

## 配置

写在 `cordis.patch.yml` 的 `config` 里（不改代码）：

```yaml
- insert:
    - id: safe-delete-guard
      name: '@local/safe-delete-guard'
      config:
        reversibleCommand: 'py.cmd dsh-tools\safe-delete.py'   # 拒绝消息里推荐的可逆命令
        allowScriptDirs:                                        # 额外允许放/跑脚本的目录（绝对路径）
          - 'D:\work\scripts'
        workspaceRoot: 'D:\Harness工作区'                        # 脚本落点与移动允许根基准
        blockFlatDeletes: true                                  # false = shell 工具只拦递归/整盘，单点删除放行
        blockInlineDeletes: true                                # 是否扫描 -c/-e 内联代码里的删除
        scanWrappedScripts: true                                # 是否扫描命令中引用的脚本内容
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `reversibleCommand` | `py.cmd dsh-tools\safe-delete.py` | 拒绝消息里的替代命令前缀 |
| `allowScriptDirs` | `[]` | 额外允许写脚本与作为移动允许根的目录（绝对路径） |
| `workspaceRoot` | `D:\Harness工作区` | 会话临时/`dsh-tools`/`dsh-plugins` 落点基准，也是 Move/Rename 同允许根基准 |
| `blockFlatDeletes` | `true` | shell 工具是否也拦单点删除（`del`、`Remove-Item`、`rm`、裸 `rd/rmdir` 等） |
| `blockInlineDeletes` | `true` | 是否拦 `python -c` / `node -e` 内联代码里的直接删除 |
| `scanWrappedScripts` | `true` | 是否读命令引用的脚本进行内容扫描 |

### 写文件工具的落点检查（1.2.9 起保留）

`write` / `edit` / `apply_patch` 等写脚本扩展名（`.py/.ps1/.cmd/.bat/.sh/.js/.mjs/.cjs/.vbs/.rb/.pl`）时，只允许落在：

- `<会话目录>\临时\`
- `<workspaceRoot>\dsh-tools\`
- `<workspaceRoot>\dsh-plugins\`
- `.dsh\skills\` 或配置 `allowScriptDirs`

临时件（`_*`、`.log`、`.tmp`、`.bak`、`.old`、`.orig`、`.swp`）只允许落在会话临时目录，或 `dsh-tools\` 下的单层文件（文件名本身是临时件样式）。落在工作区根、`文档\`、C 盘临时目录等会被拒。

> 落点检查管「写到哪」；**执行时不再按落点免检**（1.2.11 起），统一看脚本内容（`trustedScripts` 与 `safe-delete.py` 除外）。

### 规则配置（1.2.11 起）

- 插件目录（`rules/` 与包内 `rules/*.json`）可追加规则数组：`{pattern, flags?, label?, ruleId?, severity?}`。坏 JSON 或单条坏正则跳过，不影响内置规则；`flags` 默认 `i`，`g/y` 会被去掉。
- `severity: "warn"` 只记审计日志、不拦截；内置默认规则仍随 `index.js`。
- `$DSH_HOME\safe-delete.json` 的 `trustedScripts` 给守卫做脚本白名单（脚本内容命中删除也放行）；其余键给 `safe-delete.py`。键校验、合并与优先级见下文。
- safe-delete.py 的源优先级：命令行 `--allow` / `--trash-dir` > 环境变量 > 配置文件 > 默认；允许根多来源累加。

## 拦截清单

**递归 / 整盘 / 破坏性操作**

| ruleId | 形态 |
| --- | --- |
| R001 / R002 | `rd /s`、`rmdir /s`、`del /s` |
| R003 / R004 | `Remove-Item -Recurse`、`rm -r` / `rm -rf` |
| R005–R008 | `format X:`、`diskpart`、`Clear-RecycleBin`、`cipher /w` |
| R009 / R010 | `sdelete`、`shred` / `mkfs` |
| R011 / R012 | `shutil.rmtree`、Node `rmSync`/`rmdirSync`/`unlinkSync` |
| R013–R017 | `robocopy /MIR|/PURGE`、`find -delete`、`rsync --delete`、`dd of=`、`truncate` |
| R018 | `git rm`、`git reset --hard` |
| R019 | `git checkout --`；`git restore file` / `git restore --` / `-W`；只放行纯 `git restore --staged|-S` 且不带 `--worktree|-W` |
| R020 | `[System.IO.File/Directory]::Delete(...)`、`[IO.File/Directory]::Delete(...)`、`deltree` |
| R021 | PowerShell `ri` 别名（命令位） |
| R022 / R023 | Python `os.rmdir`/`os.removedirs`、`Path(...).rmdir()` |
| R024 | Node `fs.promises.rm/unlink/rmdir`、`fs.rmdir`、`rimraf` |

**单点永久删除**（`blockFlatDeletes` 只影响 shell 工具）

| ruleId | 形态 |
| --- | --- |
| F001 | `del` / `erase` |
| F007 | 裸 `rd` / `rmdir`（不带 `/s` 也算） |
| F002 | `Remove-Item` |
| F003 | `rm` |
| F004 | `unlink` |
| F005 | Python `os.remove` / `os.unlink` |
| F006 | `git clean -f` |

> 代码工具（`python` / `node` / `run_code` / `cua_run_code`）不走这张 shell 单点表：它们另把 `arguments.code` 当作执行代码，走 S001/S002 直接删除原语扫描（覆盖 `os.remove`、`os.unlink`、`Path(...).unlink()`、`require('fs').promises.rm(...)` 等；`exec`、`re.compile`、`getattr`、`subprocess` 等动态执行原语不拦）；`blockFlatDeletes` 对它们无效，`blockInlineDeletes` 控制的是 shell 字符串里的 `-c/-e` 内联代码扫描。

**移动 / 改名**

- 只有静态可证明安全的 `Move-Item` / `Rename-Item` 放行（同允许根、目标不存在、无 `-Force/-Recurse`、无通配/变量、源与目标父目录无重解析、不碰保护路径）；
- `mv`、`robocopy /MOV` 一律拒（M004）；其余 Move/Rename 情况拒绝（M000）。

**写文件**：见「写文件工具的落点检查」；另会拦临时件落点（T001）与脚本落点（T002），写进审计日志。

**命令包装**：`cmd /c|/k`、`powershell -Command/-EncodedCommand`、`bash/sh/zsh -c`、`git bash -c`、`wsl` 展开内层再判；解析失败或嵌套 >2 层拒绝。`cmd /c dir` 等只读无害放行。

**脚本**：运行 `.cmd/.bat/.ps1/.py/.js` 等脚本时扫描内容（直接删除原语、shell/cmd/PowerShell 删除动词）；不再按目录/文件名放行。脚本按 BOM / UTF-16LE / UTF-16BE / UTF-32 / NUL 启发式解码，无法确认编码即 fail-closed。

| ruleId | 形态 | 说明 |
| --- | --- | --- |
| S000 | 脚本不存在/读不到/超出大小/无法确认内容 | 兜底拒绝 |
| S001 | Python 代码中的 `os.remove/unlink/rmdir/removedirs`、`shutil.rmtree`、`Path.unlink/rmdir` | 执行位 / 脚本 / 原生 `code` 载荷扫描 |
| S002 | Node 代码中的 `fs.unlink/rm/rmdir`、`fs.promises.*`、`require(...).promises.rm/unlink/rmdir`、`rimraf` | 执行位 / 脚本 / 原生 `code` 载荷扫描 |
| P001 | 包装器嵌套超过 2 层 | 拒绝 |
| P002 | 包装器解析失败（`cmd` 缺 `/c|/k`、`powershell -EncodedCommand` 解码失败等） | 拒绝 |
| P003 | `safe-delete.py` 命令引号不闭合 | 拒绝 |
| P004 | `safe-delete.py --purge` / `--purge-older-than`（不可逆参数） | 拒绝 |
| P005 | `safe-delete.py --allow-outside`（扩大到任意路径） | 拒绝 |

**warn 规则（只记录，不拦截）**：W001 `Clear-Content` / `Set-Content -Force`、W002 `Remove-ItemProperty`、外部 `rules.json` 的 W003 `shutil.move`、W004 覆盖型写入。

## 放行方式

- **单条独立的 `safe-delete.py` 调用**：可带前置 `cd`、`Set-Location`、`pushd` 之一；脚本解析到 `<workspaceRoot>\dsh-tools\safe-delete.py`（默认 `D:\Harness工作区`），或 `SAFE_DELETE_HOME`（若设置）/当前工作目录下的 `dsh-tools\safe-delete.py`。支持带引号的路径（`py.cmd "…\safe-delete.py"`）；引号不闭合时 fail-closed；不再接受仅以 `\dsh-tools\safe-delete.py` 结尾的任意路径。
- **混合命令不再整串豁免**：只允许「`cd`/`Set-Location`/`pushd` + 一条 `safe-delete.py`」这一种两段形态走豁免；`&&`/`||` 一律不豁免；其余含 `;`/`|` 的命令按普通规则逐段分析（可能因无害而通过，但不是豁免）。
- **可逆豁免不等于参数豁免**：`safe-delete.py` 只对「默认进隔离区、可还原」的调用给豁免；携带 `--purge`/`--purge-older-than`（P004）、`--allow-outside`（P005）直接拒绝。`--to bin` 显式调用放行（进系统回收站），但 `Clear-RecycleBin` 等清空回收站的命令仍被 R007 拦截。
- **`-WhatIf` 不再是放行豁免**（PowerShell 开关不代表安全），仍会被拦。
- 误拦时：优先确认是不是数据位/脚本内容误伤；改规则或把脚本加入 `safe-delete.json` 的 `trustedScripts`（需谨慎，仅对确认安全的脚本）；不要换壳绕过守卫。

## 回收站与还原

- **两个回收站，按盘走**：目标在哪个盘就进 `<盘符>:\.dsh-trash`；跨盘改名不原子，不跨盘搬运。系统盘 C 的隔离区不开放给面板设置；配置接口会拒绝 `c:` 开头路径。
- **隔离区可见**：普通文件夹，不设隐藏属性；`--open` 或面板「前往回收站」可打开。
- **面板能分辨**：会话行标出所在盘；「前往回收站」给各盘选项；「清空回收站」可按 全部 / 单盘。
- **回收站只有人能动**：`safe-delete.py` 拒绝任何指向隔离区根内的目标；隔离区清空只能由用户在面板点；系统回收站 `Clear-RecycleBin` 由守卫 R007 拦截，模型不能自行清空。
- **改名冲突**：还原时若原位置已有同名文件，不覆盖，自动改名为 `.restored-时间戳`（再次冲突追加 `-2`、`-3`…）；原路还原与 `--restore --to` 都适用。
- **还原目标边界**：`--restore --to <目录>` 默认只能在允许根内（临时目录、当前工作区、`$DSH_HOME`、配置的 extraRoots）；越界需显式 `--allow "<目录>"` 或 `--allow-outside`。
- **保留期与自动清理（C5）**：按用户 2026-12-14 确认保持现状——默认 7 天、回收前顺手清理；但**软保护（`protectedOrigin`）条目永远不会被自动清理或腾空间删除**，只能人工 `--purge ... --confirm-protected`。

## 审计

- 守卫日志：`%LOCALAPPDATA%\dsh-safe-delete\guard.jsonl`（写不进去时退到 `%TEMP%\dsh-safe-delete\`），一行一条，含 `rule`、`ruleId`、`severity`、`blockId` 与 `command`。`test/audit-after-block.mjs` 可统计被拦后 5 分钟内的删除调用。
- safe-delete 索引 `%LOCALAPPDATA%\dsh-safe-delete\index.jsonl`；墓碑 `gone.jsonl`（记录被永久删除的条目，`--restore` 命中会返回 `gone_permanently`）。

## 配套工具：safe-delete.py

`tools/safe-delete.py`：Python 3、无第三方依赖的可逆删除实现（版本 1.2.14）。

```bash
python tools/safe-delete.py <路径>                    # 回收进同盘隔离区（默认，一步完成）
python tools/safe-delete.py <路径> --dry-run          # 只看会删什么（含 note 回显）
python tools/safe-delete.py <路径> --best-effort      # 多路径跳过不合规项继续，结果进 results[]
python tools/safe-delete.py --glob "<模式>"           # 通配批量（*/?/**），先预检；无匹配报 glob_empty
python tools/safe-delete.py <路径> --note "原因"       # 写入 manifest 的备注
python tools/safe-delete.py <路径> --to bin           # 走系统回收站（守卫允许显式调用；清空回收站仍归人）
python tools/safe-delete.py <路径> --confirm-protected # 软保护目录（文档/知识库/Memory）内的子项，只能进隔离区
python tools/safe-delete.py --list                    # 隔离区内容（含「仅 journal」条目，人类可读表格 + JSON 兼容）
python tools/safe-delete.py --open                     # 打开隔离区
python tools/safe-delete.py --restore 1|last|<id>     # 还原（可加 --to <目录>，目录须在允许根内）
python tools/safe-delete.py --restore-all --yes        # 全部还原（可加 --session 过滤）
python tools/safe-delete.py --purge <id> [<id>...] --yes # 永久删除：预检全部 id 存在与保护级别；若执行中遇到占用/权限等 IO 失败，返回 ok:false + deleted/failed/remaining，如实列出已删项与剩余项
python tools/safe-delete.py --purge <id> --yes --confirm-protected # 含软保护条目的永久删除必须人工确认
python tools/safe-delete.py --unlink-link <链接>       # 只删 symlink/junction 本体，不跟随目标
python tools/safe-delete.py --show-cfg                 # 看白名单、保护清单、优先级与版本
```

要点：

- **默认不是系统回收站**：系统回收站超配额时 Windows 会静默变成永久删除；隔离区是纯改名，秒级、不占额外空间、还原是原子操作。`--to bin` 显式选择系统回收站（守卫允许；清空系统回收站仍被 R007 拦截）。
- **位置**：优先 `<盘符>:\.dsh-trash\<会话>\<轮次>\<条目>`；盘根不可写时（如 workspace-write 沙箱）退到同卷 `D:\Harness工作区\_回收站\`。`--trash-dir` / `SAFE_DELETE_TRASH` / 配置文件可改，必须同卷。
- **允许根**：默认临时目录 + 当前工作区（`SAFE_DELETE_HOME` 可指定）+ `$DSH_HOME`；`--allow <dir>` / `SAFE_DELETE_ALLOW`（分号）/ `safe-delete.json` 的 `extraRoots` 累加。路径外默认拒并提示 `--allow "<目录>"`。
- **保护清单**：硬保护（永久拒，目标是它们的祖先也拒）：系统目录、盘根、用户根、DSH 安装目录、`dsh-tools`、`dsh-plugins\safe-delete-guard`、`dsh-tools\safe-delete.py`、`_回收站`、`.dsh\rules`、`.dsh\storages`；软保护：`文档` / `知识库` / `Memory`（目录本身与祖先永远拒；子项需 `--confirm-protected`，只能进隔离区；软保护条目不被自动清理/磁盘腾空间删除）。
- **配置文件**：`%LOCALAPPDATA%\dsh-safe-delete\config.json`（面板设置）与 `$DSH_HOME\safe-delete.json`（用户配置，后加载覆盖前者同键）。用户配置支持 `trash`、`retentionDays`、`lowFreeGb`、`lowPercent`、`extraRoots`、`trustedScripts`；未知键或类型错误整份忽略并在 stderr 提示；读取支持 UTF-8 BOM。
- **多盘批量**：按卷分组处理；跨盘中途失败保留已完成 entries，并在 `results[]` 标出未执行项与 partial 状态。
- **兼容性**：`--allow-dsh` 已失效（1.2.6 起 `.dsh` 只保护 `rules` 与 `storage`），保留为兼容参数；`--allow-tool-scratch` 仅放行 `dsh-tools\` 下 `_` 开头的单个文件。
- **墓碑**：`--purge`、自动清理、空间清理都会写入 `gone.jsonl`；`--restore` 对已永久删除条目报 `gone_permanently` 并带时间与原因。
- **--list / --restore 兜底**：全局索引不可用时扫描回收目录的 `manifest.json`；移动失败或崩溃留下的 `journal.json`（无 manifest）也会被 `--list` 标成「仅 journal」并可恢复；用 `--trash-dir` 指定的自定义隔离区同样参与 journal 扫描。

## 回收站面板（Web UI）

插件装好后，Harness 右上角有圆形悬浮球（可拖动，位置记忆在 localStorage）：

- 悬停 → 摘要「共 N 个文件 · X MB」；点击 → 正中可拖动窗口。
- 左栏按会话分组（显示文件数、轮次、最近时间、红色倒计时「预计 N 日后自动删除」）；右栏是选中会话的各轮次。
- 每行「删除」胶囊 → 二次确认（永久删除）；底部 ⚙ 设置、前往回收站、清空回收站（两段确认）。
- 设置页：回收站位置（下拉，C 盘除外）、自动删除天数、说明；改位置保存后提示迁移并逐批显示进度（已迁移 N / M 项 + 进度条）。
- 磁盘保护：读隔离区所在卷剩余空间；低于阈值（默认剩余 <1GB 或 <5%）悬浮球变红并周期告警；再删除时从最旧回收记录开始腾空间。
- 接口仅 loopback（`/safe-delete/api/*`）：同时校验 Host 头与 socket 来源地址（`127.0.0.1`/`::1`），非本机请求 403。

## 测试

在插件目录执行（Node 20+）：

```bash
node --check index.js
node test/guard-matrix.mjs
node test/replay-guard.mjs test/fixtures/replay.sanitized.jsonl
node test/strip-payloads.cjs index.js
node test/normalize-path.cjs index.js
python -m py_compile tools/safe-delete.py
python test/safe-delete-regression.py
```

当前基线：`guard-matrix` 77/77、`replay-guard` 11/11、`python test/safe-delete-regression.py` 9/9、`strip-payloads`/`normalize-path` 全过、`py_compile` 通过。

测试题与作答（历史 v1.2.11 版本；其中残露的 `.NET Delete` 正则边界、`git restore` 无 `--`、裸 `rd/rmdir` 三项已在 v1.2.12 修复；软保护自动清理、`--purge` 逐条校验等已在 v1.2.13 修复）：

- `docs/安全删除工具v1.2.11测试题_2026-12-14.md`
- `docs/安全删除工具v1.2.11测试题答案与122B作答_2026-12-14.md`

## 注意事项与已知边界

1. **会有误报**。规则已按命令位/数据位、包装器展开、脚本内容扫描收窄，但仍可能误拦；被拦优先看命令是否真的在删除位置、脚本是否真的含删除原语，确属误伤就改规则/测试，而不是换壳绕过。
2. **不替代沙箱**。它防「顺手」不防「刻意」；真正的结构性防线是 DSH 沙箱与备份。
3. **静态分析有边界**：动态拼接、加密/压缩载荷、网络下载后执行、未被识别的语法、外部程序内部逻辑（只传参给可执行文件）仍可能漏判；需要更强隔离时用沙箱。
4. **升级可能失效**：依赖 Host 的 `ctx.tools.guard` 与参数形状；DSH 大版本后请自测一条 `Remove-Item -Recurse` 与一条 `safe-delete.py --dry-run`。
5. **只覆盖装了它的 profile**；桌面端/Web 端是两套 profile。
6. **Windows 为主**；bash/POSIX 命令规则有部分覆盖，但路径判定按 Windows 盘符/反斜杠设计，Linux/macOS 未验证。
7. **审计日志不轮转**：`guard.jsonl` 会一直长，长期使用自行清理或定时轮转。
8. **`cmd /c` 无害命令放行**；包装器解析失败/N 层超限会 fail-closed 拒绝，属于预期。

## 自测

```powershell
# 应该被拦（可逆通道本身放行）
Remove-Item -Recurse -Force D:\tmp\demo
cmd /c rd /s /q D:\tmp\demo
py.cmd -c "import os; os.remove('D:\\tmp\\a.txt')"
Remove-Item D:\tmp\demo -WhatIf   # 仍会被拦：-WhatIf 不是豁免

# 应该放行
py.cmd dsh-tools\safe-delete.py "D:\tmp\demo" --dry-run
```

## English

A DSH (DeepSeek Harness) Host plugin that denies destructive delete commands *before* they run and points the model at a reversible delete tool. It hooks `ctx.tools.guard` (synchronous, global) and inspects shell/code tool command strings: recursive/full-disk deletes, flat deletes (incl. bare `rd`/`rmdir` and `.NET ::Delete`), destructive `git restore` defaults, wrappers (`cmd /c|/k`, `powershell -Command/-EncodedCommand`, `bash -c`, `wsl`, ...) expanded before matching, inline `-c/-e` code and script contents scanned (UTF-16/UTF-8/BOM decoded; unknown encodings fail closed), and safe static `Move-Item`/`Rename-Item` allowed only when provably safe. Only standalone reversible `safe-delete.py` calls pass through (plus benign data-position text); dangerous flags (`--purge`, `--purge-older-than`, `--allow-outside`) are denied, explicit `--to bin` is allowed while `Clear-RecycleBin` is blocked, and `-WhatIf` is not an exemption. A mismatched/malformed wrapper or unreadable script is denied fail-closed.

It matches lexically and reads referenced scripts: it catches slips, not deliberate obfuscation. Native code tools (`python`, `node`, `run_code`, `cua_run_code`) also have their `code` payload scanned for direct deletion primitives (S001/S002, including `os.remove`, `Path.unlink`, and `require('fs').promises.rm`; dynamic execution such as `exec`, `re.compile`, `getattr`, and `subprocess` is deliberately not matched). Pair it with a real sandbox (DSH's `workspace-write`) and backups. The companion `tools/safe-delete.py` sends deleted files to a same-volume quarantine (no third-party dependencies), with grouped restore, globs, soft protection, tombstones, and a Web UI panel.

## License

MIT. 见 [LICENSE](LICENSE)。

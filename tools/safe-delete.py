# -*- coding: utf-8 -*-
r"""
safe-delete.py -- 可逆删除。默认把目标"回收"进同盘私有隔离区，不直接抹掉。

为什么要有它（2026-10-29 定）
    起因：群友的 DSH 用 `cmd /c rd /s /q` 清 __pycache__，引号转义把参数塌成 D:\\，
    递归删掉整个 D 盘。`rd /s /q` 不进回收站，SSD 又立即 TRIM，数据没能恢复。
    教训不在"AI 会不会犯错"，而在"犯错时删掉的东西能不能拿回来"。
    所以这里把三件事做成默认：
      1) 删除 = 移动到同盘 <盘符>:\\.dsh-trash\\<时间戳>\\<名字>  —— 只是改名，秒级、必定可还原
      2) 系统目录 / 盘根 / 工具与规则目录 一律拒删（连"删它的祖先"也拒）
      3) 每次删除留 manifest + 审计索引；--restore 还原，--purge 才真删（要 --yes）

用法
    safe-delete.py <路径> [<路径>...]           # 回收（默认）
    safe-delete.py <路径> --dry-run             # 只看会删什么
    safe-delete.py <路径> --to bin              # 走系统回收站
    safe-delete.py --list                       # 看隔离区里有什么（带序号）
    safe-delete.py --restore 1                  # 按序号还原（--list 的编号）
    safe-delete.py --restore last               # 还原最近一次
    safe-delete.py --restore <id>               # 按完整 id 还原
    safe-delete.py --purge <id> --yes            # 永久删除（不可逆）
    safe-delete.py --purge-older-than 7 --yes
    safe-delete.py --show-cfg                   # 看保护清单与白名单
    ... --json                                                     # 机器可读（一次一条 JSON）
    ... --allow-outside                                            # 明确允许删白名单之外的路径
    ... --allow-tool-scratch                                       # 仅放行 dsh-tools\\ 下 _ 开头的一次性脚本（单个文件）

    （在 DSH 工作区里通常写成 py.cmd dsh-tools\\safe-delete.py；提示里的命令由 _launch() 自适应，
      不写死作者本机路径——别人照着复制不会必然失败）

为什么默认不是系统回收站
    系统回收站有配额的。超出配额的删除会被 Windows **静默变成永久删除**，不提示、不进回收站。
    隔离区是纯改名：不占额外空间、不受配额影响、还原是原子操作。
    要系统回收站显式加 --to bin（大文件会先被拦下，提醒你改走隔离区）。

    隔离区位置：优先 <盘符>:\.dsh-trash\；盘根不可写时（sandbox=workspace-write 实测就是这样）
    退到同卷的 D:\Harness工作区\_回收站\。两种位置 --list / --restore 都认。

退出码：0 成功；2 被保护规则拒绝 / 参数错误；3 执行失败
"""
import argparse
import ctypes
import datetime
import fnmatch
import json
import os
import re
import shutil
import sys
import time

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

WORKSPACE = os.path.abspath(os.environ.get("SAFE_DELETE_HOME") or os.getcwd())
TEMP = os.path.abspath(os.environ.get("TEMP") or r"C:\Windows\Temp")
TRASH_DIRNAME = ".dsh-trash"
WORKSPACE_TRASH = os.path.join(WORKSPACE, "_回收站")
TOOL_VERSION = "1.2.14"
DSH_HOME = os.environ.get("DSH_HOME") or os.path.join(
    os.environ.get("USERPROFILE", r"C:\Users\Default"), ".dsh")
DSH_ROOT = os.environ.get("DSH_ROOT") or r"D:\Software\DeepSeekHarness"
EXTRA_ROOTS = [p.strip() for p in (os.environ.get("SAFE_DELETE_ALLOW") or "").split(";") if p.strip()]
CONFIG_PATH = os.path.join(os.environ.get("LOCALAPPDATA") or TEMP, "dsh-safe-delete", "config.json")
USER_CONFIG_PATH = os.path.join(DSH_HOME, "safe-delete.json")
_CFG_WARNINGS = []

_KNOWN_CONFIG = {
    "trash": str, "retentionDays": (int, float), "lowFreeGb": (int, float),
    "lowPercent": (int, float), "extraRoots": list, "trustedScripts": list,
}


def _validate_config(obj, src):
    if not isinstance(obj, dict):
        _CFG_WARNINGS.append("配置不是 JSON 对象，忽略：%s" % src)
        return {}
    bad = []
    for k, v in obj.items():
        if k not in _KNOWN_CONFIG:
            bad.append("未知 key %s" % k)
        elif not isinstance(v, _KNOWN_CONFIG[k]):
            bad.append("%s 类型错误" % k)
        elif k in ("extraRoots", "trustedScripts") and any(not isinstance(x, str) for x in v):
            bad.append("%s 必须为字符串数组" % k)
    if bad:
        _CFG_WARNINGS.append("配置校验失败（整份忽略）：%s：%s" % (src, "; ".join(bad)))
        return {}
    return dict(obj)


def _load_config():
    merged = {}
    for src in (CONFIG_PATH, USER_CONFIG_PATH):
        if not os.path.isfile(src):
            continue
        try:
            with open(src, encoding="utf-8-sig") as f:
                merged.update(_validate_config(json.load(f), src))
        except Exception as e:
            _CFG_WARNINGS.append("配置读不了：%s（%s）" % (src, e))
    return merged


_CFG = _load_config()
for _w in _CFG_WARNINGS:
    sys.stderr.write("[配置] %s\n" % _w)

# 隔离区目录：命令行 > 环境变量 > 配置文件 > 盘根默认
TRASH_OVERRIDE = ((os.environ.get("SAFE_DELETE_TRASH") or "").strip()
                  or (str(_CFG.get("trash") or "").strip()) or None)
# 保留期与自动清理保持现状（用户 2026-12-14 明确：C5 不改；默认 7 天）
try:
    RETENTION_DAYS = float(os.environ.get("SAFE_DELETE_RETENTION_DAYS")
                           or _CFG.get("retentionDays") or 7)
except (TypeError, ValueError):
    RETENTION_DAYS = 7.0
# C 盘 DSH 主目录默认受保护；显式要求时才放开一个口子（--allow-dsh 或环境变量）
ALLOW_DSH = (os.environ.get("SAFE_DELETE_ALLOW_DSH") or "").strip().lower() not in ("", "0", "false")
STATE_DIR = os.path.join(os.environ.get("LOCALAPPDATA") or TEMP, "dsh-safe-delete")
INDEX = os.path.join(STATE_DIR, "index.jsonl")
# 墓碑：被永久删除的条目（2026-11-04 v1.2.5 加；12-09 重写本文件时丢了，12-13 合并回来）
GONE = os.path.join(STATE_DIR, "gone.jsonl")

WARN_FILES = 500
WARN_BYTES = 1024 ** 3
BIN_MAX_BYTES = 2 * 1024 ** 3

FILE_ATTRIBUTE_REPARSE_POINT = 0x400


class Refuse(Exception):
    def __init__(self, code, message, hint=""):
        Exception.__init__(self, message)
        self.code = code
        self.message = message
        self.hint = hint


def _long(p):
    """把 8.3 短名（如 技术部~1）展开成长名，否则路径比较会假不匹配。"""
    try:
        buf = ctypes.create_unicode_buffer(32768)
        n = ctypes.windll.kernel32.GetLongPathNameW(ctypes.c_wchar_p(p), buf, 32768)
        if n:
            return buf.value
    except Exception:
        pass
    return p


def _nc(p):
    """规范成可比较的绝对路径：abspath 会把 .. 抹平，normcase 统一大小写。"""
    p = _long(os.path.abspath(p))
    p = os.path.normcase(p)
    if len(p) > 3 and p.endswith("\\"):
        p = p.rstrip("\\")
    return p


def _under(child, parent):
    c, p = _nc(child), _nc(parent)
    if c == p:
        return True
    if not p.endswith("\\"):
        p += "\\"
    return c.startswith(p)


def _drive_root(path):
    return os.path.splitdrive(os.path.abspath(path))[0] + "\\"


def _protected_layers():
    """(硬保护前缀, 不可删祖先, 软保护前缀) 三组。

    只收**真实存在**的路径——不存在的路径按字符串算祖先会误伤
    （比如把 D:\\projects 当成 D:\\projects\\文档 的祖先）。

    硬保护：落在里面永远拒；软保护（文档/知识库/Memory）：
    目标本身可删（需 --confirm-protected，且只能进隔离区），但绝不删根目录本身。
    """
    up = os.environ.get("USERPROFILE", "")
    local = os.environ.get("LOCALAPPDATA", "")
    roaming = os.environ.get("APPDATA", "")
    under = [
        r"C:\Windows",
        r"C:\Program Files",
        r"C:\Program Files (x86)",
        r"C:\ProgramData",
        r"C:\System Volume Information",
        r"C:\Recovery",
        r"C:\Boot",
        r"C:\$Recycle.Bin",
        r"C:\PerfLogs",
        DSH_ROOT,
        os.path.join(WORKSPACE, "dsh-tools"),
        os.path.join(WORKSPACE, "dsh-plugins", "safe-delete-guard"),
        os.path.join(WORKSPACE, "dsh-tools", "safe-delete.py"),
        WORKSPACE_TRASH,
    ]
    if DSH_HOME:
        under.append(os.path.join(DSH_HOME, "rules"))
        under.append(os.path.join(DSH_HOME, "storages"))
    soft = [
        os.path.join(WORKSPACE, "文档"),
        os.path.join(WORKSPACE, "知识库"),
        os.path.join(WORKSPACE, "Memory"),
    ]
    ancestor = list(under) + list(soft) + [
        WORKSPACE,
        os.path.join(WORKSPACE, "会话"),
        TEMP,
        "C:\\", "D:\\", "E:\\", "F:\\", "G:\\",
        os.environ.get("SystemDrive", "C:") + "\\",
    ]
    if up:
        ancestor += [up, os.path.join(up, "Desktop"), os.path.join(up, "Documents"),
                     os.path.join(up, "Downloads")]
    if local:
        ancestor.append(local)
    if roaming:
        ancestor.append(roaming)
    seen, uniq_under, uniq_anc = set(), [], []
    for p in under:
        k = _nc(p)
        if k in seen or not os.path.exists(p):
            continue
        seen.add(k)
        uniq_under.append(p)
    seen2, uniq_soft = set(), []
    for p in soft:
        k = _nc(p)
        if k in seen2 or not os.path.exists(p):
            continue
        seen2.add(k)
        uniq_soft.append(p)
    seen3 = set()
    for p in ancestor:
        k = _nc(p)
        if k in seen3 or not os.path.exists(p):
            continue
        seen3.add(k)
        uniq_anc.append(p)
    return uniq_under, uniq_anc, uniq_soft


def _protected():
    hard, anc, soft = _protected_layers()
    return hard + soft, anc


def _allow_roots(extra=None):
    """允许删除的根：临时目录 + 工作区 + `.dsh`（2026-11-07 起）+ 环境/参数的额外目录。

    `.dsh` 加进来是因为用户定了：它不再整棵受保护（rules/ 与 storages/ 仍单独保护）。
    """
    cfg_extra = _CFG.get("extraRoots") or []
    roots = ([TEMP, WORKSPACE, DSH_HOME] + EXTRA_ROOTS + list(cfg_extra)
             + list(extra or []))
    out, seen = [], set()
    for r in roots:
        if not isinstance(r, str) or not r.strip():
            continue
        ap = os.path.abspath(r)
        k = _nc(ap)
        if k not in seen:
            seen.add(k)
            out.append(ap)
    return out


def _free_bytes(path):
    try:
        return shutil.disk_usage(_drive_root(path) or path).free
    except OSError:
        return None


def _make_room(target, need):
    """目标卷快满时，按放入时间从最旧的开始永久删除，直到腾出 need + 512MB。

    这是"磁盘满 → 再删除 → 先清最早"的实现；只在本次回收需要空间时触发。
    """
    free = _free_bytes(target)
    if free is None:
        return 0
    margin = 512 * 1024 * 1024
    if free >= need + margin:
        return 0
    vol = _drive_root(target)
    recs = [r for r in _read_index() if _under(r.get("entry_dir") or "", vol)]
    recs.sort(key=lambda r: str(r.get("created") or ""))
    removed = 0
    for r in recs:
        if free >= need + margin:
            break
        if _is_protected_origin(r):
            continue
        entry = r.get("entry_dir")
        if not entry or not os.path.isdir(entry):
            continue
        size = sum(int(i.get("bytes") or 0) for i in (r.get("items") or []))
        try:
            _rimraf(entry, [r.get("root")])
            removed += 1
            _mark_gone(r.get("id"), "空间不足，自动清理最早的回收记录")
            free += size
        except Exception:
            pass
    if removed:
        sys.stderr.write("[空间] 目标盘不足，已永久删除 %d 条最早的回收记录\n" % removed)
    return removed


def _trash_candidates(path, override=None):
    """隔离区候选，按优先级：

    1. 显式指定的目录（--trash-dir / SAFE_DELETE_TRASH）——必须与目标同卷
    2. 盘根 <X>:\\.dsh-trash
    3. 同卷的工作区 _回收站（盘根写不进去时兜底，比如 sandbox=workspace-write）

    同卷是硬要求：跨卷 rename 不是原子的。
    """
    out = []
    vol = os.path.splitdrive(os.path.abspath(path))[0].lower()
    for cand in (override, TRASH_OVERRIDE):
        if not cand:
            continue
        c = os.path.abspath(cand)
        if os.path.splitdrive(c)[0].lower() == "c:":
            continue                      # 禁止往系统盘写
        if os.path.splitdrive(c)[0].lower() == vol:
            out.append(c)
    out.append(os.path.join(_drive_root(path), TRASH_DIRNAME))
    if vol == os.path.splitdrive(WORKSPACE)[0].lower():
        out.append(WORKSPACE_TRASH)
    return out


def _all_trash_roots(extra=()):
    """静态隔离区根：不读索引（否则和 _read_index 互相递归）。
    索引里记录的额外根（自定义 --trash-dir 建的）由调用方作为 extra 传进来。"""
    roots = {WORKSPACE_TRASH}
    for letter in "CDEFGHIJKLMNOPQRSTUVWXYZ":
        roots.add(letter + ":\\.dsh-trash")
    if TRASH_OVERRIDE:
        roots.add(os.path.abspath(TRASH_OVERRIDE))
    for r in extra:
        if r:
            roots.add(os.path.abspath(r))
    return roots


def _auto_purge(days, verbose=True, extra_roots=()):
    """隔离区里超过保留期的东西永久删除。返回删掉的 id 列表。"""
    if days is None or days <= 0:
        return []
    cutoff = time.time() - float(days) * 86400
    removed = []
    for rec in _read_index(extra_roots):
        if _is_protected_origin(rec):
            continue
        entry = rec.get("entry_dir") or ""
        if not entry or not os.path.isdir(entry):
            continue
        try:
            ts = datetime.datetime.fromisoformat(rec["created"]).timestamp()
        except Exception:
            continue
        if ts >= cutoff:
            continue
        try:
            _rimraf(entry, [rec.get("root")])
            removed.append(rec["id"])
            _mark_gone(rec["id"], "超过保留期自动清理")
        except Exception as e:
            if verbose:
                sys.stderr.write("[warn] 自动清理失败 %s：%s\n" % (rec["id"], e))
    for rec in _read_index(extra_roots):
        _prune_empty(rec.get("root"))
    if removed and verbose:
        sys.stderr.write("[清理] 隔离区超过 %.0f 天，已永久删除 %d 项\n" % (days, len(removed)))
    return removed


def _is_protected_origin(rec):
    return bool(rec.get("protectedOrigin")
                or any(i.get("protectedOrigin") for i in (rec.get("items") or [])))


def _in_trash(p, extra=()):
    return any(_under(p, r) for r in _all_trash_roots(extra))


def _is_reparse(path):
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return bool(getattr(st, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT)


def _measure(path):
    """返回 (kind, 文件数, 字节数)。不跟随 symlink / junction。"""
    if os.path.islink(path) or _is_reparse(path):
        return "link", 1, 0
    if os.path.isfile(path):
        try:
            return "file", 1, os.path.getsize(path)
        except OSError:
            return "file", 1, 0
    if not os.path.isdir(path):
        return "other", 0, 0
    files, size = 0, 0
    stack = [path]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for e in it:
                    try:
                        if e.is_dir(follow_symlinks=False):
                            if e.is_symlink():
                                files += 1
                            else:
                                stack.append(e.path)
                        else:
                            files += 1
                            size += e.stat(follow_symlinks=False).st_size
                    except OSError:
                        files += 1
        except OSError:
            pass
    return "dir", files, size


def _check(path, args):
    """通过就返回 (kind, files, bytes, protectedOrigin)；不合规抛 Refuse。"""
    ap = os.path.abspath(path)
    if not os.path.exists(ap):
        raise Refuse("not_found", "不存在：%s" % ap, "拼错路径了？换一个再试。")
    if len(_nc(ap)) <= 3:
        raise Refuse("drive_root", "拒绝删除盘符根目录：%s" % ap, "盘根一律不动。")
    hard, ancestor, soft = _protected_layers()
    protected_origin = False
    # 2026-10-30：工具目录整体受保护，导致"自己写的一次性补丁脚本"也清不掉。
    # 开一个窄口子：仅 --allow-tool-scratch + 直接位于 dsh-tools 下 + 普通文件 + 名字以 _ 开头。
    # 目录、子目录里的文件、工具正本（不看名字）都不受影响。
    tool_dir = os.path.join(WORKSPACE, "dsh-tools")
    scratch_ok = (
        getattr(args, "allow_tool_scratch", False)
        and os.path.isfile(ap)
        and os.path.basename(ap).startswith("_")
        and _nc(os.path.dirname(ap)) == _nc(tool_dir)
    )
    if not _under(ap, TEMP):
        for p in hard:
            if _under(ap, p):
                if scratch_ok and _nc(p) == _nc(tool_dir):
                    continue
                raise Refuse("protected", "拒绝删除受保护目录：%s" % p,
                             "系统目录 / 工具目录 / 规则目录一律不可删；要清理请指明它下面的具体子项。")
        for p in soft:
            if _under(ap, p):
                if _nc(ap) == _nc(p):
                    raise Refuse("protected_self", "这是受保护的根目录本身，不能删：%s" % p,
                                 "要清理就指向它下面的具体子项。")
                if not getattr(args, "confirm_protected", False):
                    raise Refuse("protected",
                                 "目标在软保护目录里：%s（%s）" % (ap, p),
                                 "确认要删就加 --confirm-protected；只能进隔离区，不能进系统回收站。")
                if getattr(args, "to", "trash") == "bin":
                    raise Refuse("protected_bin", "软保护目录里的东西不能直接进系统回收站：%s" % ap,
                                 "它进回收站后不归本工具管；改用默认隔离区（去掉 --to bin）。")
                protected_origin = True
    for p in ancestor:
        if _nc(p) == _nc(ap):
            raise Refuse("protected_self", "这是受保护的根目录本身，不能删：%s" % p,
                         "要清理就指向它下面的具体子项。")
        if _under(p, ap):
            raise Refuse("ancestor", "拒绝删除包含受保护路径的目录：%s" % p,
                         "这个目标把 %s 套在里面了，先缩小范围。" % p)
    if _in_trash(ap, [getattr(args, "trash_dir", None)]):
        raise Refuse("in_trash", "目标已在隔离区里：%s" % ap,
                     "永久删除用 --purge <id> --yes。")
    if _is_reparse(ap):
        raise Refuse("reparse", "目标是 symlink / junction，不跟着走：%s" % ap,
                     "只删链接本身用 --unlink-link；要删目标请换成真实路径。")
    allowed = _allow_roots(getattr(args, "allow", None))
    if not any(_under(ap, r) for r in allowed):
        if not args.allow_outside:
            raise Refuse("outside", "不在允许删除的根目录内：%s" % ap,
                         "白名单：%s。长期请把所在目录加进 safe-delete.json 的 extraRoots；"
                         "本次临时放行：加 --allow \"%s\"（或 --allow-outside）。"
                         % (" ; ".join(allowed), os.path.dirname(ap)))
    kind, files, size = _measure(ap)
    return kind, files, size, protected_origin


def _unhide(path):
    """隔离区要看得见：清掉隐藏属性（老版本建的目录会带）。"""
    try:
        k32 = ctypes.windll.kernel32
        attr = k32.GetFileAttributesW(ctypes.c_wchar_p(path))
        if attr == 0xFFFFFFFF or not (attr & 0x2):
            return
        k32.SetFileAttributesW(ctypes.c_wchar_p(path), attr & ~0x2)
    except Exception:
        pass



def _safe_folder(s, fallback="未命名会话"):
    s = re.sub(r'[\\/:*?"<>|]+', "_", (s or "")).strip(" .")
    return s[:40] or fallback


def _session_label():
    """从 DSH 的投影缓存里取「会话名 + 当前轮次」，取不到就给中性标签。

    投影缓存是内部实现：升级后可能变，所以任何异常都退化成 未命名会话/手动。
    """
    sid = os.environ.get("DSH_SESSION_ID", "").strip()
    name, turn = "", None
    if sid:
        p = os.path.join(DSH_HOME, "storages", "session_projcache", "sessions", sid + ".json")
        try:
            with open(p, encoding="utf-8") as f:
                rows = (json.load(f).get("record") or {}).get("rows") or {}
            name = ((rows.get("title") or {}).get("val") or "").strip()
            turn = ((rows.get("sessionStats") or {}).get("val") or {}).get("lastTurn")
            # 投影缓存是异步刷的：新一轮刚开始时 lastTurn 还停在上一轮。
            # 用 turnBoundary.openTurnStartSeq 和已有 turnOutline 的 seq 比对，
            # 只有在"开着的这一轮比已知最后一轮还新"时才 +1。
            tb = (rows.get("turnBoundary") or {}).get("val") or {}
            open_seq = tb.get("openTurnStartSeq")
            outline = ((rows.get("turnOutline") or {}).get("val") or {}).get("turns") or []
            seqs = [x.get("seq") for x in outline if isinstance(x.get("seq"), int)]
            if (isinstance(open_seq, int) and seqs and isinstance(turn, int)
                    and open_seq > max(seqs)):
                turn = turn + 1
        except Exception:
            pass
    return _safe_folder(name), (int(turn) if isinstance(turn, int) and turn > 0 else None)


def _turn_label(turn):
    return ("第%d轮" % turn) if turn else "手动"


def _now_id():
    return time.strftime("%Y%m%d-%H%M%S") + "-" + ("%04x" % (os.getpid() & 0xFFFF))


def _launch():
    """提示里给出「照抄就能跑」的命令，但不写死作者本机的路径。

    1) 脚本旁边有同名 .cmd 包装 → 用它（如 safe-delete.cmd）
    2) 脚本落在 dsh-tools\\ 且同目录有 py.cmd（本机包装）→ py.cmd dsh-tools\\safe-delete.py
    3) 其余（别人的机器 / 直接 python 跑）→ python safe-delete.py

    写死 py.cmd dsh-tools\\... 的后果：别人照抄必然失败（本机裸 python 也不存在，所以本机要选 2）。
    """
    argv0 = sys.argv[0] or "safe-delete.py"
    d = os.path.dirname(os.path.abspath(argv0))
    base = os.path.basename(argv0)
    if base.lower().endswith(".py"):
        if os.path.isfile(os.path.join(d, os.path.splitext(base)[0] + ".cmd")):
            return os.path.splitext(base)[0] + ".cmd"
        if os.path.basename(d).lower() == "dsh-tools" and os.path.isfile(os.path.join(d, "py.cmd")):
            return "py.cmd dsh-tools" + "\\" + base
        return "python " + base
    return base


def _iso(path, kind, files, size):
    return {"orig": path, "kind": kind, "files": files, "bytes": size}


def _mark_gone(rec_id, reason):
    """给被永久删除的条目立墓碑。

    2026-11-04 加：B 站评论「清之前该标一句已永久删除，不然还以为能捡回来」——
    核代码后发现更糟：还原一条已被清掉的记录会**静默返回 ok:true / 0 项**，
    看起来像成功。现在永久删除时留一条墓碑，还原时能明确说"没了、什么时候没的"。
    2026-12-09 重写本文件时这个功能整块丢失，12-13 从仓库版合并回来。
    """
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(GONE, "a", encoding="utf-8") as f:
            f.write(json.dumps({"id": rec_id,
                                "gone_at": datetime.datetime.now().isoformat(timespec="seconds"),
                                "reason": reason},
                               ensure_ascii=False) + "\n")
    except OSError:
        pass


def _gone_map():
    """id → {gone_at, reason}（后写的覆盖先写的）。"""
    out = {}
    try:
        with open(GONE, encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    r = json.loads(line)
                    out[r.get("id")] = r
                except Exception:
                    continue
    except OSError:
        pass
    return out


def _do_trash(items, args):
    entry_id = _now_id()
    first = items[0]["orig"]
    for it in items[1:]:
        if _nc(_drive_root(it["orig"])) != _nc(_drive_root(first)):
            raise Refuse("cross_drive", "一次只能处理同一个盘上的目标：%s 与 %s 不同盘。"
                         % (first, it["orig"]),
                         "分两次跑；跨盘改名不是原子的，这里不做。")
    sess = (getattr(args, "session", None) or "").strip()
    turn = getattr(args, "turn", None)
    if not sess:
        sess, auto_turn = _session_label()
        if turn is None:
            turn = auto_turn
    else:
        sess = _safe_folder(sess)
    tdir = _turn_label(turn)
    _make_room(first, sum(int(i.get("bytes") or 0) for i in items))
    root = None
    for cand in _trash_candidates(first, getattr(args, "trash_dir", None)):
        try:
            os.makedirs(os.path.join(cand, sess, tdir, entry_id), exist_ok=False)
            root = cand
            break
        except FileExistsError:
            continue
        except OSError:
            continue
    if not root:
        raise Refuse("trash_unwritable",
                     "隔离区建不出来（盘根和工作区都不可写）：%s" % first,
                     "检查 sandbox 策略；别改成直接删，先告诉我。")
    entry_dir = os.path.join(root, sess, tdir, entry_id)
    _unhide(root)
    note = getattr(args, "note", None) or ""
    protected_origin = any(bool(i.get("protectedOrigin")) for i in items)
    journal_path = os.path.join(entry_dir, "journal.json")
    journal = {
        "id": entry_id, "created": datetime.datetime.now().isoformat(timespec="seconds"),
        "root": root, "entryRel": os.path.relpath(entry_dir, root),
        "session": sess, "turn": turn, "turnLabel": tdir, "note": note,
        "items": items, "moved": [], "status": "in_progress",
        "protectedOrigin": protected_origin, "toolVersion": TOOL_VERSION,
        "cwd": os.getcwd(),
    }
    try:
        with open(journal_path, "w", encoding="utf-8") as f:
            json.dump(journal, f, ensure_ascii=False, indent=1)
    except OSError:
        pass
    moved = []
    for it in items:
        src = it["orig"]
        base = os.path.basename(src.rstrip("\\")) or "item"
        dest = os.path.join(entry_dir, base)
        n = 1
        while os.path.exists(dest):
            n += 1
            dest = os.path.join(entry_dir, "%s (%d)" % (base, n))
        try:
            os.rename(src, dest)
        except OSError as e:
            # 逆序回滚已移动项；回滚失败如实报告，不掩盖部分状态
            rolled, rollback_failed = [], []
            for done in reversed(moved):
                try:
                    os.rename(done["dest"], done["orig"])
                    rolled.append(done["orig"])
                except OSError:
                    rollback_failed.append({"orig": done["orig"], "dest": done["dest"]})
            journal["moved"] = [{"orig": m["orig"], "dest": m["dest"]} for m in moved]
            journal["status"] = "failed"
            journal["failed"] = {"orig": src, "dest": dest, "error": str(e),
                                 "rolledBack": rolled, "rollbackFailed": rollback_failed}
            try:
                with open(journal_path, "w", encoding="utf-8") as f:
                    json.dump(journal, f, ensure_ascii=False, indent=1)
            except OSError:
                pass
            raise Refuse("move_failed", "移动到隔离区失败：%s -> %s（%s）" % (src, dest, e),
                         "同盘改名失败通常是权限或被占用；已回滚 %d 项，回滚失败 %d 项；journal 在 %s。"
                         % (len(rolled), len(rollback_failed), journal_path))
        moved.append(dict(it, dest=dest))
        journal["moved"] = [{"orig": m["orig"], "dest": m["dest"]} for m in moved]
        try:
            with open(journal_path, "w", encoding="utf-8") as f:
                json.dump(journal, f, ensure_ascii=False, indent=1)
        except OSError:
            pass
    manifest = {
        "id": entry_id,
        "created": datetime.datetime.now().isoformat(timespec="seconds"),
        "tool": "safe-delete.py",
        "toolVersion": TOOL_VERSION,
        "mode": "trash",
        "root": root,
        "session": sess,
        "turn": turn,
        "turnLabel": tdir,
        "entryRel": os.path.relpath(entry_dir, root),
        "cwd": os.getcwd(),
        "note": note,
        "protectedOrigin": protected_origin,
        "items": moved,
    }
    with open(os.path.join(entry_dir, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    try:
        os.remove(journal_path)
    except OSError:
        pass
    _append_index(manifest)
    return entry_id, root, moved


def _do_bin(items):
    if sys.platform != "win32":
        raise Refuse("os", "系统回收站模式只在 Windows 可用。")
    user32 = ctypes.windll.shell32

    class SHFILEOPSTRUCTW(ctypes.Structure):
        _fields_ = [
            ("hwnd", ctypes.c_void_p),
            ("wFunc", ctypes.c_uint),
            ("pFrom", ctypes.c_wchar_p),
            ("pTo", ctypes.c_wchar_p),
            ("fFlags", ctypes.c_ushort),
            ("fAnyOperationsAborted", ctypes.c_int),
            ("hNameMappings", ctypes.c_void_p),
            ("lpszProgressTitle", ctypes.c_wchar_p),
        ]

    FO_DELETE = 3
    FOF_ALLOWUNDO = 0x40
    FOF_NOCONFIRMATION = 0x10
    FOF_SILENT = 0x4
    FOF_NOERRORUI = 0x400
    flags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI
    done = []
    for it in items:
        src = it["orig"]
        op = SHFILEOPSTRUCTW()
        op.wFunc = FO_DELETE
        op.pFrom = src + "\0\0"
        op.pTo = None
        op.fFlags = flags
        rc = user32.SHFileOperationW(ctypes.byref(op))
        if rc != 0:
            raise Refuse("bin_failed", "系统回收站拒绝：%s（SHFileOperation 返回 %d）" % (src, rc),
                         "该盘可能关闭了回收站；改用默认的隔离区模式（去掉 --to bin）。")
        done.append(it)
    return done


def _append_index(manifest):
    rec = {
        "id": manifest["id"],
        "created": manifest["created"],
        "mode": manifest["mode"],
        "root": manifest["root"],
        "entry_dir": os.path.join(manifest["root"], manifest.get("entryRel") or manifest["id"]),
        "items": [{"orig": i["orig"], "dest": i.get("dest"), "kind": i["kind"],
                   "files": i["files"], "bytes": i["bytes"]} for i in manifest["items"]],
        "cwd": manifest.get("cwd"),
        "note": manifest.get("note", ""),
        "protectedOrigin": bool(manifest.get("protectedOrigin")),
        "toolVersion": manifest.get("toolVersion", ""),
    }
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(INDEX, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError as e:
        # sandbox 是 workspace-write 时 %LOCALAPPDATA% 不可写；不算失败——
        # manifest.json 已经落在回收目录里，_read_index 会扫盘补上。
        sys.stderr.write("[note] 全局索引写不进去（%s）；manifest 在 %s，--list 会自动扫描回收目录。\n"
                         % (e, os.path.join(manifest["root"], manifest["id"])))


def _record_from_manifest(d):
    try:
        root = d["root"]
        return {
            "id": d["id"],
            "created": d["created"],
            "mode": d.get("mode", "trash"),
            "root": root,
            "entry_dir": os.path.join(root, d.get("entryRel") or d["id"]),
            "items": [{"orig": i["orig"], "dest": i.get("dest"), "kind": i.get("kind"),
                       "files": i.get("files", 0), "bytes": i.get("bytes", 0)} for i in d["items"]],
            "cwd": d.get("cwd"),
            "session": d.get("session") or "",
            "turn": d.get("turn"),
            "turnLabel": d.get("turnLabel") or "",
            "note": d.get("note", ""),
            "protectedOrigin": bool(d.get("protectedOrigin")),
            "toolVersion": d.get("toolVersion", ""),
        }
    except Exception:
        return None


def _record_from_journal(journal_path):
    try:
        with open(journal_path, encoding="utf-8") as f:
            d = json.load(f)
        entry_dir = os.path.dirname(journal_path)
        root = d.get("root") or entry_dir
        by_orig = {it.get("orig"): it for it in (d.get("items") or [])}
        items = []
        for m in (d.get("moved") or []):
            base = dict(by_orig.get(m.get("orig")) or {})
            base.update(m)
            if base.get("orig") and base.get("dest"):
                items.append(base)
        if not items:
            # 一条都没搬走时仍要能看到这条记录（至少能人工看 journal）。
            for it in (d.get("items") or []):
                x = dict(it)
                x["dest"] = x.get("dest") or ""
                items.append(x)
        created = d.get("created")
        if not created:
            try:
                created = datetime.datetime.fromtimestamp(
                    os.path.getmtime(journal_path)).isoformat(timespec="seconds")
            except OSError:
                created = "?"
        return {
            "id": d.get("id") or os.path.basename(entry_dir),
            "created": created,
            "mode": "trash",
            "root": root,
            "entry_dir": entry_dir,
            "items": [{"orig": i.get("orig"), "dest": i.get("dest"),
                       "kind": i.get("kind"), "files": i.get("files", 0),
                       "bytes": i.get("bytes", 0),
                       "protectedOrigin": bool(i.get("protectedOrigin"))}
                      for i in items],
            "cwd": d.get("cwd"),
            "session": d.get("session") or "",
            "turn": d.get("turn"),
            "turnLabel": d.get("turnLabel") or "",
            "note": d.get("note", ""),
            "protectedOrigin": bool(d.get("protectedOrigin")
                                    or any(i.get("protectedOrigin") for i in items)),
            "toolVersion": d.get("toolVersion", ""),
            "journalOnly": True,
            "journalStatus": d.get("status", ""),
        }
    except Exception:
        return None



def _iter_manifests(root, depth=3):
    """在隔离区里找 manifest.json：兼容旧的一层 <entry>/ 与新的 <会话>/<轮次>/<entry>/。"""
    def walk(cur, level):
        try:
            names = os.listdir(cur)
        except OSError:
            return
        for name in names:
            path = os.path.join(cur, name)
            if os.path.isfile(os.path.join(path, "manifest.json")):
                yield os.path.join(path, "manifest.json")
            elif level < depth:
                for x in walk(path, level + 1):
                    yield x
    return walk(root, 1)


def _iter_journals(root, depth=3):
    def walk(cur, level):
        try:
            names = os.listdir(cur)
        except OSError:
            return
        for name in names:
            path = os.path.join(cur, name)
            if os.path.isfile(os.path.join(path, "journal.json")):
                yield os.path.join(path, "journal.json")
            elif level < depth:
                for x in walk(path, level + 1):
                    yield x
    return walk(root, 1)


def _scan_manifests(extra_roots=()):
    """扫隔离区目录里的 manifest.json —— 索引丢了、或索引写不进去时也能 --list / --restore。"""
    recs = []
    for root in sorted(_all_trash_roots(extra_roots)):
        if not os.path.isdir(root):
            continue
        for mf in _iter_manifests(root):
            try:
                with open(mf, encoding="utf-8") as f:
                    d = json.load(f)
            except Exception:
                continue
            r = _record_from_manifest(d)
            if r:
                recs.append(r)
    return recs


def _scan_journals(extra_roots=()):
    recs = []
    for root in sorted(_all_trash_roots(extra_roots)):
        if not os.path.isdir(root):
            continue
        for jf in _iter_journals(root):
            r = _record_from_journal(jf)
            if r:
                recs.append(r)
    return recs


def _read_index(extra_roots=()):
    """以磁盘为准：先扫 manifest（真实位置），再用索引补历史记录。

    索引是缓存，可能在布局变更后过期（例如早期写的是 <root>/<id>）。
    extra_roots 用于调用方显式指定的隔离区（如 --trash-dir），
    保证第一次移动失败留下的 journal-only 条目也能被 --list/--restore 看到。"""
    recs, seen = [], set()
    indexed = []
    if os.path.exists(INDEX):
        try:
            with open(INDEX, encoding="utf-8", errors="replace") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        indexed.append(json.loads(line))
                    except Exception:
                        continue
        except OSError:
            pass
    extra = [r.get("root") for r in indexed if r.get("root")]
    extra.extend(os.path.abspath(x) for x in extra_roots if x)
    for d in _scan_manifests(extra):
        if d["id"] not in seen:
            seen.add(d["id"])
            recs.append(d)
    entry_seen = {_nc(r.get("entry_dir") or "") for r in recs if r.get("entry_dir")}
    for d in _scan_journals(extra):
        ed = _nc(d.get("entry_dir") or "")
        if d.get("id") in seen or (ed and ed in entry_seen):
            continue
        seen.add(d.get("id"))
        if ed:
            entry_seen.add(ed)
        recs.append(d)
    for d in indexed:
        if d.get("id") not in seen:
            seen.add(d.get("id"))
            recs.append(d)
    return recs


def _prune_empty(root):
    """自底向上剪掉隔离区里的空目录（只删空目录）。"""
    if not root or not os.path.isdir(root):
        return
    base = os.path.normcase(os.path.normpath(root))
    for _ in range(40):
        changed = False
        for dirpath, _dirnames, _filenames in os.walk(root, topdown=False):
            if os.path.normcase(os.path.normpath(dirpath)) == base:
                continue
            try:
                if not os.listdir(dirpath):
                    os.rmdir(dirpath)
                    changed = True
            except OSError:
                pass
        if not changed:
            break


def _rimraf(path, extra_roots=()):
    """永久删除：只在隔离区内部使用，不跟随 reparse point。"""
    p = os.path.abspath(path)
    if not _in_trash(p, extra_roots):
        raise Refuse("purge_scope", "拒绝永久删除隔离区之外的路径：%s" % p)
    _rimraf_raw(p)


def _rimraf_raw(p):
    if os.path.islink(p) or _is_reparse(p):
        os.unlink(p)
        return
    if os.path.isdir(p):
        for name in os.listdir(p):
            _rimraf_raw(os.path.join(p, name))
        os.rmdir(p)
    else:
        os.unlink(p)


def _human(n):
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return ("%d %s" % (n, unit)) if unit == "B" else ("%.1f %s" % (n, unit))
        n = float(n) / 1024.0
    return "%d B" % n


def _batch_results(plan, errs, entries=None, moved_only=False, failure=None):
    """统一批量结果：每项 ok/reason/entry（保留旧字段兼容）。"""
    entry_for = {}
    for ent in entries or []:
        info = {"id": ent.get("id"), "root": ent.get("root")}
        for it in ent.get("items", []) or []:
            try:
                entry_for[_nc(it["orig"])] = info
            except Exception:
                pass
    out = []
    for it in plan or []:
        rec = {"path": it.get("orig"), "ok": True, "kind": it.get("kind"),
               "files": it.get("files"), "bytes": it.get("bytes")}
        ent = entry_for.get(_nc(it.get("orig") or ""))
        if ent:
            rec["entry"] = ent
        elif moved_only:
            f = failure or {}
            rec["ok"] = False
            rec["code"] = f.get("code", "not_moved")
            rec["reason"] = f.get("message", "未执行（前一组失败后中止）")
        out.append(rec)
    for er in errs or []:
        out.append({"path": er.get("path"), "ok": False, "code": er.get("code"),
                    "reason": er.get("message"), "hint": er.get("hint", "")})
    return out


def _emit(obj, as_json):
    if as_json:
        print(json.dumps(obj, ensure_ascii=False))
        return
    if "ok" not in obj:
        return
    if not obj["ok"]:
        e = obj["error"]
        print("[拒绝] %s" % e["message"])
        if e.get("hint"):
            print("       %s" % e["hint"])
        return
    act = obj.get("action")
    if act == "trash":
        entries = obj.get("entries") or [{"id": obj.get("id"), "items": obj.get("items", [])}]
        for ent in entries:
            its = ent.get("items", [])
            print("[回收] %s  %d 项 / %d 个文件 / %s" % (
                ent.get("id"), len(its), sum(i["files"] for i in its),
                _human(sum(i["bytes"] for i in its))))
            for i in its:
                mark = "  [软保护来源]" if i.get("protectedOrigin") else ""
                print("   - %s  ->  %s%s" % (i["orig"], i["dest"], mark))
        if len(entries) == 1:
            print("[还原] %s --restore %s" % (_launch(), entries[0].get("id")))
        for er in obj.get("skipped_errors", []) or []:
            print("[跳过] %s（%s）" % (er.get("path"), er.get("message")))
    elif act == "dry_run":
        if obj.get("unlink_link"):
            print("[预演] 会删除 %d 个链接本身" % len(obj["items"]))
        else:
            print("[预演] 会回收 %d 项 / %d 个文件 / %s" % (len(obj["items"]),
                                                 sum(i["files"] for i in obj["items"]),
                                                 _human(sum(i["bytes"] for i in obj["items"]))))
        for i in obj["items"]:
            if "link" in i:
                print("   - %s  (链接)" % i["link"])
            else:
                print("   - %s  (%s, %d 个文件)%s" % (
                    i["orig"], i["kind"], i["files"],
                    "  [软保护]" if i.get("protectedOrigin") else ""))
        if obj.get("note"):
            print("   备注：%s" % obj["note"])
        for er in obj.get("skipped_errors", []) or []:
            print("[跳过] %s（%s）" % (er.get("path"), er.get("message")))
    elif act == "bin":
        print("[回收站] %d 项已进系统回收站" % len(obj["items"]))
        for i in obj["items"]:
            print("   - %s" % i["orig"])
    elif act == "restore":
        print("[还原] %d 项" % len(obj["items"]))
        for i in obj["items"]:
            print("   - %s" % i["orig"])
        for f in obj.get("failed", []) or []:
            print("   ! 失败 %s：%s" % (f.get("orig"), f.get("error")))
    elif act == "restore_all":
        for r in obj.get("results", []):
            print("[还原] %s  %d 项成功 / %d 项失败" % (
                r.get("id"), len(r.get("restored", [])), len(r.get("failed", []))))
    elif act == "unlink_link":
        print("[链接] 已删除 %d 个链接本身" % len(obj["items"]))
        for i in obj["items"]:
            print("   - %s" % i.get("link"))
    elif act == "purge":
        print("[永久删除] %s  %d 项" % (obj["id"], len(obj["items"])))
    elif act == "list":
        for n, r in enumerate(obj["items"], 1):
            total_bytes = sum(i.get("bytes") or 0 for i in r["items"])
            mark = " [软保护]" if r.get("protectedOrigin") else ""
            if r.get("journalOnly"):
                mark += " [仅journal%s]" % (("/" + r["journalStatus"]) if r.get("journalStatus") else "")
            print("%2d) %s  %-14s %-7s %s  %d 项 %s  %s%s%s" % (
                n, r["id"], (r.get("session") or "-")[:14], (r.get("turnLabel") or "-"),
                r["created"], len(r["items"]), _human(total_bytes), r.get("sample", ""),
                mark,
                ("  备注：" + r.get("note", "")) if r.get("note") else ""))
        if obj["items"]:
            print("[还原] --restore 1  或  --restore last  或  --restore <完整 id>  "
                  "或 --restore-all --yes")


def _fail(code, message, hint, as_json):
    _emit({"ok": False, "error": {"code": code, "message": message, "hint": hint}}, as_json)
    raise SystemExit(1 if code in (
        "move_failed", "trash_unwritable", "restore_failed", "restore_partial",
        "bin_failed", "unlink_failed") else 2)


def _expand_glob(pattern):
    """手工展开 glob（不把通配符交给 PowerShell/CMD）；** 递归，不跟 symlink/junction。"""
    pat = os.path.abspath(pattern)
    drive, rest = os.path.splitdrive(pat)
    parts = [p for p in rest.replace("/", "\\").split("\\") if p]
    cands = [drive + "\\"]
    for part in parts:
        nxt = []
        if part == "**":
            for base in cands:
                if not os.path.isdir(base) or _is_reparse(base):
                    continue
                for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
                    dirnames[:] = [d for d in dirnames
                                   if not _is_reparse(os.path.join(dirpath, d))]
                    nxt.append(dirpath)
                    for fn in filenames:
                        nxt.append(os.path.join(dirpath, fn))
        else:
            for base in cands:
                if not os.path.isdir(base):
                    continue
                try:
                    entries = list(os.scandir(base))
                except OSError:
                    continue
                for ent in entries:
                    if fnmatch.fnmatch(ent.name.lower(), part.lower()):
                        nxt.append(ent.path)
        cands = nxt
    return _drop_descendants(sorted({os.path.abspath(p) for p in cands if os.path.lexists(p)}))


def _drop_descendants(paths):
    """路径表里已有祖先目录时，丢掉其中被覆盖的子项（避免先移父再移子）。"""
    items = [os.path.abspath(p) for p in paths]
    keys = {_nc(p) for p in items}
    out = []
    for p in items:
        cur = os.path.dirname(p)
        covered = False
        while cur and cur != p:
            if _nc(cur) in keys:
                covered = True
                break
            nxt = os.path.dirname(cur)
            if nxt == cur:
                break
            cur = nxt
        if not covered:
            out.append(p)
    return out


def _check_link(path, args):
    """只删链接本身（junction/symlink），不跟着目标走。返回链接绝对路径。"""
    ap = os.path.abspath(path)
    if not os.path.lexists(ap):
        raise Refuse("not_found", "不存在：%s" % ap, "拼错路径了？")
    if not _is_reparse(ap):
        raise Refuse("not_link", "不是 symlink / junction：%s" % ap, "普通文件请走正常删除。")
    if len(_nc(ap)) <= 3:
        raise Refuse("drive_root", "拒绝删除盘符根目录：%s" % ap)
    hard, ancestor, soft = _protected_layers()
    for p in hard + soft:
        if _under(ap, p):
            if getattr(args, "allow_tool_scratch", False):
                tool_dir = os.path.join(WORKSPACE, "dsh-tools")
                if (os.path.isfile(ap) or _is_reparse(ap)) and os.path.basename(ap).startswith("_") \
                        and _nc(os.path.dirname(ap)) == _nc(tool_dir) and _nc(p) == _nc(tool_dir):
                    continue
            raise Refuse("protected", "拒绝删除受保护目录里的链接：%s（%s）" % (ap, p))
    for p in ancestor:
        if _nc(p) == _nc(ap):
            raise Refuse("protected_self", "这是受保护的根目录本身，不能删：%s" % p)
    allowed = _allow_roots(getattr(args, "allow", None))
    if not any(_under(ap, r) for r in allowed) and not getattr(args, "allow_outside", False):
        raise Refuse("outside", "不在允许删除的根目录内：%s" % ap,
                     "白名单：%s。本次临时放行：加 --allow \"%s\"（或 --allow-outside）。"
                     % (" ; ".join(allowed), os.path.dirname(ap)))
    return ap


def _unique_restore_target(target, used=None):
    if not os.path.lexists(target):
        if used is not None:
            used.add(_nc(target))
        return target
    base = target + ".restored-" + time.strftime("%Y%m%d-%H%M%S")
    cand = base
    n = 2
    while os.path.lexists(cand) or (used is not None and _nc(cand) in used):
        cand = "%s-%d" % (base, n)
        n += 1
    if used is not None:
        used.add(_nc(cand))
    return cand


def _restore_one(rec, args, to_dir=None, renamed_used=None):
    """还原一条记录；逐项继续，不因单项失败丢下其余项。返回 (restored, failed, leftover)。"""
    if renamed_used is None:
        renamed_used = set()
    alive = [it for it in rec.get("items", [])
             if it.get("dest") and os.path.lexists(it.get("dest"))]
    restored, failed = [], []
    for it in alive:
        dest = it.get("dest")
        orig = it["orig"]
        try:
            os.makedirs(os.path.dirname(orig) or ".", exist_ok=True)
        except OSError:
            pass
        target = os.path.join(to_dir, os.path.basename(orig.rstrip("\\")) or "item") \
            if to_dir else orig
        if to_dir:
            try:
                os.makedirs(to_dir, exist_ok=True)
            except OSError as e:
                failed.append({"orig": orig, "dest": dest, "error": str(e)})
                continue
        if os.path.lexists(target):
            target = _unique_restore_target(target, renamed_used)
        try:
            os.rename(dest, target)
            restored.append({"orig": orig, "target": target})
        except OSError as e:
            failed.append({"orig": orig, "dest": dest, "error": str(e)})
    leftover = [it for it in rec.get("items", [])
                if it.get("dest") and os.path.lexists(it.get("dest"))]
    entry_dir = rec.get("entry_dir", "")
    if not leftover and entry_dir and os.path.isdir(entry_dir):
        left = [n for n in os.listdir(entry_dir) if n not in ("manifest.json", "journal.json")]
        if not left:
            try:
                for meta in ("manifest.json", "journal.json"):
                    p = os.path.join(entry_dir, meta)
                    if os.path.isfile(p):
                        os.remove(p)
                os.rmdir(entry_dir)
            except OSError:
                pass
    return restored, failed, leftover


def _restore_target_dir(args):
    if args.to in ("trash", "bin"):
        return None
    ap = os.path.abspath(args.to)
    allowed = _allow_roots(getattr(args, "allow", None))
    if not any(_under(ap, r) for r in allowed) and not getattr(args, "allow_outside", False):
        raise Refuse("outside", "还原目标不在允许的根目录内：%s" % ap,
                     "白名单：%s。本次临时放行：加 --allow \"%s\"（或 --allow-outside）。"
                     % (" ; ".join(allowed), ap))
    return ap


def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("paths", nargs="*")
    ap.add_argument("--to", default="trash",
                    help="回收模式 trash（默认）/ bin（系统回收站）；还原时也可作目标目录")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--yes", "-y", action="store_true")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--allow-outside", action="store_true")
    ap.add_argument("--allow-tool-scratch", action="store_true",
                    help="仅放行 dsh-tools\\ 下直接存放、文件名以 _ 开头的单个文件（清理一次性脚本用）；"
                         "工具目录本身、子目录、正本一律仍拒")
    ap.add_argument("--allow", action="append", metavar="DIR",
                    help="额外允许删除的根目录（可重复）；也可用环境变量 SAFE_DELETE_ALLOW（分号分隔）")
    ap.add_argument("--confirm-protected", action="store_true",
                    help="允许删除软保护目录（文档/知识库/Memory）内的子项；只能进隔离区")
    ap.add_argument("--glob", action="append", metavar="PATTERN",
                    help="glob 模式（可重复）；由本工具展开，路径仍须在允许根内")
    ap.add_argument("--best-effort", action="store_true",
                    help="多路径时跳过不合规项，处理其余项（默认全部预检，有一项失败全不做）")
    ap.add_argument("--allow-cross-drive-bin", action="store_true",
                    help="允许 --to bin 跨卷（需同时加 --yes；默认拒绝）")
    ap.add_argument("--note", metavar="TEXT", help="写入 manifest 的备注（说明这次删除的目的）")
    ap.add_argument("--open", action="store_true", help="在资源管理器打开隔离区目录（--list 后也可用）")
    ap.add_argument("--unlink-link", action="store_true",
                    help="只删除 symlink/junction 链接本身（不跟目标）；仍禁止系统/软保护目录")
    ap.add_argument("--allow-dsh", action="store_true",
                    help="[已失效，保留兼容] 2026-11-07 起 .dsh 不再整棵受保护；只保护 rules/ 与 storages/")
    ap.add_argument("--max-files", type=int, default=WARN_FILES)
    ap.add_argument("--max-bytes", type=int, default=WARN_BYTES)
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--restore", nargs="?", const="last", metavar="ID|序号|last",
                    help="还原一条回收记录：--restore 1（--list 里的序号）/ --restore last / --restore <完整 id>")
    ap.add_argument("--restore-all", action="store_true",
                    help="还原全部存活记录（可配 --session 过滤）；需 --yes")
    ap.add_argument("--purge", nargs="+", metavar="ID")
    ap.add_argument("--purge-older-than", type=float, metavar="DAYS")
    ap.add_argument("--trash-dir", metavar="DIR",
                    help="自定义隔离区目录（必须与目标同卷）；也可用环境变量 SAFE_DELETE_TRASH")
    ap.add_argument("--retention-days", type=float, metavar="DAYS",
                    help="回收后保留多少天自动永久删除，默认 7；0 = 不自动清"
                    "（也可用环境变量 SAFE_DELETE_RETENTION_DAYS）")
    ap.add_argument("--no-auto-purge", action="store_true",
                    help="本次不做过期清理（保留期设置不变）")
    ap.add_argument("--session", metavar="NAME", help="覆盖会话名（默认从 DSH 取）")
    ap.add_argument("--turn", type=int, metavar="N", help="覆盖轮次（默认从 DSH 取）")
    ap.add_argument("--show-cfg", action="store_true")
    args = ap.parse_args()
    extra_roots = [args.trash_dir] if args.trash_dir else []
    global ALLOW_DSH
    if getattr(args, "allow_dsh", False):
        ALLOW_DSH = True
    js = args.json

    if args.show_cfg:
        hard, ancestor, soft = _protected_layers()
        print("safe-delete.py 版本：%s" % TOOL_VERSION)
        print("允许删除的根：")
        for r in _allow_roots():
            print("  + %s" % _long(r))
        print("永远拒绝（硬保护）：")
        for r in hard:
            print("  - %s" % _long(r))
        print("软保护（目录本身永远拒；子项需 --confirm-protected，只能进隔离区）：")
        for r in soft:
            print("  ~ %s" % _long(r))
        print("受信任脚本（$DSH_HOME\\safe-delete.json 的 trustedScripts；守卫对它们免脚本内容扫描）：")
        for r in (_CFG.get("trustedScripts") or []):
            print("  * %s" % r)
        print("永远拒绝（目标是它的祖先）：")
        for r in ancestor:
            print("  - %s" % _long(r))
        print("隔离区：%s" % (os.path.abspath(args.trash_dir) if args.trash_dir
                              else (TRASH_OVERRIDE and os.path.abspath(TRASH_OVERRIDE))
                              or "<盘符>:\\.dsh-trash"))
        print("        盘根不可写时退到 %s（同卷）" % WORKSPACE_TRASH)
        print("        目录默认可见（不设隐藏属性）")
        ret = args.retention_days if args.retention_days is not None else RETENTION_DAYS
        print("保留期：%s 天（回收后超过这个天数自动永久删除；0 = 不自动清）"
              % ("不自动清" if ret <= 0 else "%.0f" % ret))
        print("索引：%s" % INDEX)
        print("墓碑：%s（永久删除过的条目；--restore 命中它会明确说「取不回来了」）" % GONE)
        print("配置文件：%s（旧） + %s（用户）" % (CONFIG_PATH, USER_CONFIG_PATH))
        print("配置优先级：命令行 --allow/--trash-dir > 环境变量 SAFE_DELETE_ALLOW/SAFE_DELETE_TRASH"
              " > 配置文件 > 内置默认（多来源的允许根累加）")
        print("默认隔离区：%s" % "<盘符>:\\.dsh-trash")
        if args.open:
            for r in _all_trash_roots([args.trash_dir] if args.trash_dir else []):
                if os.path.isdir(r):
                    try:
                        os.startfile(r)
                    except OSError:
                        pass
        return 0

    if args.list:
        recs = _read_index(extra_roots)
        recs = [r for r in recs if os.path.isdir(r.get("entry_dir", ""))]
        recs.sort(key=lambda r: r["created"], reverse=True)
        out = {"ok": True, "action": "list",
               "items": [dict(r, sample="; ".join(os.path.basename(i["orig"]) for i in r["items"][:3]))
                         for r in recs]}
        gone_ids = _gone_map()
        if gone_ids:
            out["gone"] = list(gone_ids.values())
        _emit(out, js)
        if not js and not recs:
            print("隔离区是空的。")
        if not js and gone_ids:
            print("另有 %d 条已被永久删除（自动清理 / --purge），还原不了；明细在 %s"
                  % (len(gone_ids), GONE))
        if args.open:
            for r in _all_trash_roots([args.trash_dir] if args.trash_dir else []):
                if os.path.isdir(r):
                    try:
                        os.startfile(r)
                    except OSError:
                        pass
        return 0

    if args.unlink_link:
        if not args.paths:
            _fail("no_path", "没有给链接路径。", "用法：%s --unlink-link <链接>" % _launch(), js)
        items, errs = [], []
        for raw in args.paths:
            try:
                ap = _check_link(raw, args)
                items.append({"link": ap})
            except Refuse as e:
                errs.append({"path": raw, "code": e.code, "message": e.message, "hint": e.hint})
        if errs and not args.best_effort:
            _emit({"ok": False, "errors": errs, "error": errs[0]}, js)
            return 2
        if args.dry_run:
            _emit({"ok": True, "action": "dry_run", "unlink_link": True,
                   "items": items, "errors": errs}, js)
            return 0
        done, failed = [], []
        for it in items:
            try:
                p = it["link"]
                if _is_reparse(p) and os.path.isdir(p) and not os.path.islink(p):
                    os.rmdir(p)
                else:
                    os.unlink(p)
                done.append({"link": p})
            except OSError as e:
                failed.append({"link": it["link"], "error": str(e)})
        if failed:
            _emit({"ok": False, "action": "unlink_link", "items": done,
                   "failed": failed, "errors": errs,
                   "error": {"code": "unlink_failed", "message": "删除链接失败 %d 项" % len(failed),
                             "hint": "检查占用/权限后重试。"}}, js)
            return 1
        _emit({"ok": True, "action": "unlink_link", "items": done, "errors": errs}, js)
        return 0

    if args.restore or args.restore_all:
        try:
            to_dir = _restore_target_dir(args)
        except Refuse as e:
            _fail(e.code, e.message, e.hint, js)
        if args.restore_all:
            lively = [r for r in _read_index(extra_roots) if os.path.isdir(r.get("entry_dir", ""))]
            if args.session:
                lively = [r for r in lively if (r.get("session") or "") == args.session]
            lively.sort(key=lambda r: r["created"], reverse=True)
            if not lively:
                _emit({"ok": True, "action": "restore_all", "items": []}, js)
                return 0
            if not args.yes:
                _fail("need_yes", "还原全部 %d 条，需要 --yes：" % len(lively)
                      + ", ".join(r["id"] for r in lively),
                      "先 --list 确认，再带 --yes。", js)
            results, any_fail = [], False
            used = set()
            for rec in lively:
                restored, failed, leftover = _restore_one(rec, args, to_dir, used)
                if failed:
                    any_fail = True
                results.append({"id": rec["id"], "restored": restored,
                                "failed": failed, "leftover": leftover})
            _emit({"ok": not any_fail, "action": "restore_all", "results": results,
                   **({"error": {"code": "restore_partial",
                                 "message": "部分还原失败", "hint": "见 results[].failed"}}
                      if any_fail else {})}, js)
            return 1 if any_fail else 0
        lively = [r for r in _read_index(extra_roots) if os.path.isdir(r.get("entry_dir", ""))]
        lively.sort(key=lambda r: r["created"], reverse=True)
        key = str(args.restore)
        if key == "last":
            rec = lively[0] if lively else None
        elif key.isdigit() and 1 <= int(key) <= len(lively):
            rec = lively[int(key) - 1]
        else:
            rec = next((r for r in lively if r["id"] == key), None)
        if not rec:
            gone = _gone_map().get(key)
            if gone:
                _fail("gone_permanently",
                      "这条已于 %s 被永久删除（%s），取不回来了。"
                      % (gone.get("gone_at", "?"), gone.get("reason", "原因未记录")),
                      "回收站只保「还没被永久删除」的那些；--list 能看到的都还能还原。", js)
            _fail("no_such_id", "找不到这条回收记录：%s" % key,
                  "先 --list 看编号，再 --restore 1 / --restore last。", js)
        restored, failed, leftover = _restore_one(rec, args, to_dir)
        if not restored and failed:
            _fail("restore_failed", "还原失败：%s" % failed[0].get("error", ""),
                  "目标可能已被重新创建，先处理冲突再试；系统/软保护目录不在此处处理。", js)
        if not restored:
            _fail("restore_unavailable",
                  "这条的目录已经不在了（可能被自动清理永久删除），没有可还原的内容。",
                  "先 --list 看还能还原哪些。", js)
        if failed:
            _emit({"ok": False, "action": "restore", "id": rec["id"],
                   "items": restored, "failed": failed, "leftover": leftover,
                   "error": {"code": "restore_partial",
                             "message": "部分还原失败 %d 项" % len(failed),
                             "hint": "失败项仍在隔离区；先处理冲突再重试。"}}, js)
            return 1
        _emit({"ok": True, "action": "restore", "id": rec["id"], "items": restored}, js)
        return 0

    if args.purge or args.purge_older_than is not None:
        if args.purge:
            wanted = []
            for rid in args.purge:
                if rid not in wanted:
                    wanted.append(rid)
            by_id = {r["id"]: r for r in _read_index(extra_roots)
                     if os.path.isdir(r.get("entry_dir", ""))}
            missing = [rid for rid in wanted if rid not in by_id]
            if missing:
                _fail("no_such_id",
                      "找不到这些回收记录（未删除任何东西）：%s" % ", ".join(missing),
                      "先 --list 查完整 id；--purge 会先校验全部 id，全部通过才开始永久删除。", js)
            recs = [by_id[rid] for rid in wanted]
        else:
            cutoff = time.time() - args.purge_older_than * 86400
            recs = []
            for r in _read_index(extra_roots):
                try:
                    ts = datetime.datetime.fromisoformat(r["created"]).timestamp()
                except Exception:
                    continue
                if ts < cutoff:
                    recs.append(r)
        recs = [r for r in recs if os.path.isdir(r.get("entry_dir", ""))]
        if not recs:
            _emit({"ok": True, "action": "purge", "id": "-", "items": []}, js)
            return 0
        if not args.yes:
            _fail("need_yes", "永久删除不可逆，需要 --yes：%s"
                  % ", ".join(r["id"] for r in recs), "先 --list 确认，再带 --yes 重跑。", js)
        protected_ids = [r["id"] for r in recs if _is_protected_origin(r)]
        if protected_ids and not args.confirm_protected:
            _fail("protected_purge",
                  "这些回收记录来自软保护目录，永久删除需要 --yes 和 --confirm-protected"
                  "（未删除任何东西）：%s" % ", ".join(protected_ids),
                  "先确认内容确实不要了，再加 --confirm-protected。", js)
        total_id = ",".join(r["id"] for r in recs)
        deleted_ids, deleted_items = [], []
        for idx, r in enumerate(recs):
            try:
                _rimraf(r["entry_dir"], [r.get("root")])
            except Exception as e:
                # 预检通过不代表每个文件都删得掉（被占用/无权限）。
                # 已完成的条目已落墓碑；失败项与后续未尝试项如实返回，不伪装成全部成功。
                remaining = [x["id"] for x in recs[idx:]]
                for root in _all_trash_roots(extra_roots):
                    _prune_empty(root)
                _emit({
                    "ok": False, "action": "purge", "id": total_id,
                    "items": deleted_items,
                    "deleted": deleted_ids,
                    "failed": {"id": r["id"], "entry_dir": r["entry_dir"],
                               "error": str(e)},
                    "remaining": remaining,
                    "error": {
                        "code": "purge_io_failed",
                        "message": "永久删除中途失败：已删除 %d 条，剩余 %d 条；%s 删除失败（%s）"
                                   % (len(deleted_ids), len(remaining), r["id"], e),
                        "hint": "失败项可能被占用或无权限；处理后可重新 --purge 剩余 id。",
                    },
                }, js)
                return 1
            _mark_gone(r["id"], "手动 --purge")
            deleted_ids.append(r["id"])
            deleted_items.append({"orig": r["entry_dir"]})
        for root in _all_trash_roots(extra_roots):
            _prune_empty(root)
        _emit({"ok": True, "action": "purge", "id": total_id, "items": deleted_items}, js)
        return 0

    if args.to not in ("trash", "bin"):
        _fail("bad_to", "--to 只接受 trash 或 bin（还原时可写目录）：%s" % args.to,
              "检查参数。", js)
    if not args.paths and not args.glob:
        _fail("no_path", "没有给路径。", "用法：%s <路径> [--dry-run]" % _launch(), js)

    raw_targets = list(args.paths or [])
    glob_errors = []
    for pat in (args.glob or []):
        matches = _expand_glob(pat)
        if not matches:
            glob_errors.append({"path": pat, "code": "glob_empty",
                                "message": "glob 没有匹配到任何路径：%s" % pat,
                                "hint": "检查模式；路径必须落在允许根内。"})
        raw_targets.extend(matches)
    seen_targets, uniq_targets = set(), []
    for p in raw_targets:
        k = _nc(os.path.abspath(p))
        if k not in seen_targets:
            seen_targets.add(k)
            uniq_targets.append(p)
    uniq_targets = _drop_descendants(uniq_targets)
    plan, errs = [], list(glob_errors)
    for raw in uniq_targets:
        try:
            kind, files, size, protected_origin = _check(raw, args)
            item = _iso(os.path.abspath(raw), kind, files, size)
            if protected_origin:
                item["protectedOrigin"] = True
            plan.append(item)
        except Refuse as e:
            errs.append({"path": raw, "code": e.code, "message": e.message, "hint": e.hint})
    if errs and not args.best_effort:
        first = errs[0]
        _emit({"ok": False, "results": _batch_results(plan, errs), "plan": plan, "errors": errs,
               "error": {"code": first["code"], "message": first["message"],
                         "hint": first.get("hint", "")}}, js)
        return 2
    if not plan:
        if errs:
            _emit({"ok": False, "results": [], "errors": errs, "error": errs[0]}, js)
            return 2
        _fail("no_path", "没有任何可处理的路径。", "用法：%s <路径> [--dry-run]" % _launch(), js)

    n_files = sum(i["files"] for i in plan)
    n_bytes = sum(i["bytes"] for i in plan)
    need_yes = n_files > args.max_files or n_bytes > args.max_bytes
    if args.to == "bin" and n_bytes > BIN_MAX_BYTES:
        _fail("bin_too_big", "目标 %s 超过系统回收站的安全阈值，可能被静默永久删除。"
              % _human(n_bytes), "改走默认隔离区（去掉 --to bin），它一定能还原。", js)

    if args.dry_run:
        _emit({"ok": True, "action": "dry_run", "items": plan,
               "results": _batch_results(plan, errs),
               "note": args.note or "", "skipped_errors": errs}, js)
        return 0

    if need_yes and not args.yes:
        _fail("need_yes", "目标较大（%d 个文件 / %s），需要 --yes 确认。"
              % (n_files, _human(n_bytes)), "先加 --dry-run 看一眼，再带 --yes。", js)

    # 过期清理：每次真正回收之前顺手做一次，避免隔离区无限长。
    # --restore / --purge / --list 不触发（否则想还原一条 7 天前的会被先删掉）。
    ret = args.retention_days if args.retention_days is not None else RETENTION_DAYS
    if not args.no_auto_purge:
        removed = _auto_purge(ret, verbose=not js, extra_roots=extra_roots)
        if removed and js:
            sys.stderr.write("[清理] 已按 %.0f 天保留期永久删除 %d 项\n" % (ret, len(removed)))

    try:
        if args.to == "bin":
            drives = {_nc(_drive_root(i["orig"])) for i in plan}
            if len(drives) > 1:
                if not args.allow_cross_drive_bin:
                    _fail("cross_drive_bin",
                          "--to bin 的目标跨卷，可能被系统回收站部分处理：%s"
                          % ", ".join(sorted(drives)),
                          "分卷执行，或显式加 --allow-cross-drive-bin --yes。", js)
                if not args.yes:
                    _fail("need_yes", "跨卷进系统回收站需要 --yes 确认。",
                          "确认后加 --yes 重跑。", js)
            done = _do_bin(plan)
            _emit({"ok": True, "action": "bin", "items": done,
                   "skipped_errors": errs}, js)
        else:
            groups = {}
            for it in plan:
                groups.setdefault(_nc(_drive_root(it["orig"])), []).append(it)
            entries = []
            for _k, group in groups.items():
                try:
                    entry_id, root, moved = _do_trash(group, args)
                except Refuse as e:
                    if entries:
                        _emit({"ok": False, "action": "trash", "entries": entries,
                               "items": [m for e0 in entries for m in e0["items"]],
                               "results": _batch_results(plan, errs, entries, moved_only=True,
                                                          failure={"code": e.code, "message": e.message}),
                               "error": {"code": e.code, "message": e.message, "hint": e.hint}},
                              js)
                        return 1
                    raise
                entries.append({"id": entry_id, "root": root, "items": moved})
            if len(entries) == 1:
                e0 = entries[0]
                _emit({"ok": True, "action": "trash", "id": e0["id"], "root": e0["root"],
                       "items": e0["items"], "entries": entries,
                       "results": _batch_results(plan, errs, entries),
                       "skipped_errors": errs}, js)
            else:
                _emit({"ok": True, "action": "trash", "entries": entries,
                       "items": [m for e in entries for m in e["items"]],
                       "results": _batch_results(plan, errs, entries),
                       "skipped_errors": errs}, js)
    except Refuse as e:
        _fail(e.code, e.message, e.hint, js)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

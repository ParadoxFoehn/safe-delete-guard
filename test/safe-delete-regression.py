# -*- coding: utf-8 -*-
"""safe-delete.py 回归（隔离在临时 WORKSPACE，不碰真实用户文件/索引）。

用法：py.cmd test\\safe-delete-regression.py
"""
import json
import os
import stat
import sys
import tempfile
import time
from shutil import rmtree as rmt
from subprocess import run as run_tool

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOL = os.path.join(ROOT, "tools", "safe-delete.py")


def run(home, args, extra_env=None):
    env = dict(os.environ)
    env["SAFE_DELETE_HOME"] = home
    env["SAFE_DELETE_TRASH"] = os.path.join(home, "_trash")
    env["LOCALAPPDATA"] = os.path.join(home, "_appdata")
    env["PYTHONIOENCODING"] = "utf-8"
    if extra_env:
        env.update(extra_env)
    p = run_tool([sys.executable, TOOL] + args, cwd=home, env=env,
                 capture_output=True, text=True, encoding="utf-8", errors="replace")
    return p.returncode, p.stdout, p.stderr


def jrun(home, args, extra_env=None):
    rc, out, err = run(home, args + ["--json"], extra_env)
    try:
        data = json.loads(out.strip().splitlines()[-1]) if out.strip() else {}
    except Exception:
        data = {}
    return rc, data, out, err


def make_entry(home, name, content="x"):
    p = os.path.join(home, name)
    with open(p, "w", encoding="utf-8") as f:
        f.write(content)
    return p


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


def main():
    session_tmp = r"D:\Harness工作区\会话\安全删除工具版本对比与误删案例\临时"
    os.makedirs(session_tmp, exist_ok=True)
    base = tempfile.mkdtemp(prefix="sd-reg-", dir=session_tmp)
    passed = 0
    try:
        home = os.path.join(base, "home")
        os.makedirs(home, exist_ok=True)
        os.makedirs(os.path.join(home, "文档"), exist_ok=True)

        # P0-1 缺失 id：一个都不能删
        a = make_entry(home, "p01-a.txt")
        rc, data, out, err = jrun(home, [a])
        check(rc == 0 and data.get("ok"), "trash a: %s" % out)
        id1 = data["id"]
        rc, data, out, err = jrun(home, ["--purge", id1, "no-such-id", "--yes"])
        check(rc != 0 and data.get("ok") is False, "missing purge should fail: %s" % out)
        rc, data, out, err = jrun(home, ["--list"])
        check(any(x["id"] == id1 for x in data.get("items", [])), "id1 deleted before precheck")
        passed += 1

        # P0-1 含软保护记录：id2 必须先被校验，id1 不能被删
        secret = make_entry(home, "文档/secret.txt", "s")
        rc, data, out, err = jrun(home, [secret, "--confirm-protected"])
        check(rc == 0 and data.get("ok"), "trash secret: %s" % out)
        id2 = data["id"]
        rc, data, out, err = jrun(home, ["--purge", id1, id2, "--yes"])
        check(rc != 0 and data.get("ok") is False, "protected purge should fail before delete: %s" % out)
        rc, data, out, err = jrun(home, ["--list"])
        ids = [x["id"] for x in data.get("items", [])]
        check(id1 in ids and id2 in ids, "partial purge happened: %s" % ids)
        passed += 1

        # P0-2 自动清理不能绕过软保护
        home2 = os.path.join(base, "home2")
        os.makedirs(os.path.join(home2, "文档"), exist_ok=True)
        normal = make_entry(home2, "old-normal.txt", "n")
        rc, data, out, err = jrun(home2, [normal])
        check(rc == 0 and data.get("ok"), "home2 trash normal: %s" % out)
        nid = data["id"]
        secret2 = make_entry(home2, "文档/old-secret.txt", "s")
        rc, data, out, err = jrun(home2, [secret2, "--confirm-protected"])
        check(rc == 0 and data.get("ok"), "home2 trash secret: %s" % out)
        sid = data["id"]
        # 把两条记录的 created 改成很久以前；manifest 是磁盘真相，索引是缓存
        for rid in (nid, sid):
            for dp, _dn, fns in os.walk(os.path.join(home2, "_trash")):
                if "manifest.json" in fns:
                    mp = os.path.join(dp, "manifest.json")
                    with open(mp, encoding="utf-8") as f:
                        m = json.load(f)
                    if m.get("id") == rid:
                        m["created"] = "2020-01-01T00:00:00"
                        with open(mp, "w", encoding="utf-8") as f:
                            json.dump(m, f, ensure_ascii=False)
        fresh = make_entry(home2, "fresh.txt", "f")
        rc, data, out, err = jrun(home2, [fresh, "--retention-days", "0.00001"])
        check(rc == 0 and data.get("ok"), "trash fresh: %s" % out)
        rc, data, out, err = jrun(home2, ["--list"])
        ids = [x["id"] for x in data.get("items", [])]
        check(sid in ids, "soft-protected entry auto-purged")
        check(nid not in ids, "normal expired entry not auto-purged")
        passed += 1

        # P1-4 glob ** 不能同时包含父目录与子项
        home3 = os.path.join(base, "home3")
        os.makedirs(os.path.join(home3, "tree", "sub"), exist_ok=True)
        make_entry(home3, "tree/a.txt")
        make_entry(home3, "tree/sub/b.txt")
        rc, data, out, err = jrun(home3, ["--glob", os.path.join(home3, "tree", "**"), "--dry-run"])
        check(rc == 0 and data.get("ok"), "glob dry-run: %s" % out)
        origs = [x["orig"] for x in data.get("items", [])]
        check(origs == [os.path.join(home3, "tree")], "glob plan not topmost only: %s" % origs)
        passed += 1

        # P2 --restore 原路冲突自动改名
        home4 = os.path.join(base, "home4")
        os.makedirs(home4, exist_ok=True)
        f4 = make_entry(home4, "conflict.txt", "old")
        rc, data, out, err = jrun(home4, [f4])
        rid4 = data["id"]
        with open(f4, "w", encoding="utf-8") as f:
            f.write("new")
        rc, data, out, err = jrun(home4, ["--restore", rid4])
        if rc != 0:
            # id 可能是编号需要查；这里只用 id
            pass
        check(rc == 0 and data.get("ok"), "restore conflict: %s | %s" % (out, err))
        with open(f4, encoding="utf-8") as f:
            check(f.read() == "new", "existing file overwritten")
        cands = [x for x in os.listdir(home4) if x.startswith("conflict.txt.restored-")]
        check(len(cands) == 1, "restored conflict file missing: %s" % os.listdir(home4))
        passed += 1

        # P2 --restore --to 必须在允许根内
        home5 = os.path.join(base, "home5")
        os.makedirs(home5, exist_ok=True)
        f5 = make_entry(home5, "r5.txt", "r")
        rc, data, out, err = jrun(home5, [f5])
        rid5 = data["id"]
        outside = os.path.join(base, "outside-target")
        rc, data, out, err = jrun(home5, ["--restore", rid5, "--to", outside])
        check(rc != 0 and data.get("ok") is False, "restore to outside allowed root should fail: %s" % out)
        passed += 1

        # P2 journal-only 条目可见且可恢复
        home6 = os.path.join(base, "home6")
        os.makedirs(home6, exist_ok=True)
        root6 = os.path.join(home6, "_trash")
        entry6 = os.path.join(root6, "s", "t", "journalonly1")
        os.makedirs(entry6, exist_ok=True)
        moved = os.path.join(entry6, "moved.txt")
        with open(moved, "w", encoding="utf-8") as f:
            f.write("journal")
        orig6 = os.path.join(home6, "orig-moved.txt")
        with open(os.path.join(entry6, "journal.json"), "w", encoding="utf-8") as f:
            json.dump({"id": "journalonly1", "created": "2026-12-15T00:00:00",
                       "root": root6, "session": "s", "turn": 1, "turnLabel": "t",
                       "note": "", "status": "failed",
                       "items": [{"orig": orig6, "dest": moved, "kind": "file",
                                  "files": 1, "bytes": 1}],
                       "moved": [{"orig": orig6, "dest": moved}]}, f, ensure_ascii=False)
        rc, data, out, err = jrun(home6, ["--list"])
        check(rc == 0 and any(x.get("id") == "journalonly1" for x in data.get("items", [])),
              "journal-only entry not listed: %s" % out)
        rc, data, out, err = jrun(home6, ["--restore", "journalonly1"])
        check(rc == 0 and data.get("ok"), "journal-only restore failed: %s %s" % (out, err))
        check(os.path.isfile(orig6) and open(orig6, encoding="utf-8").read() == "journal",
              "journal-only file not restored")
        passed += 1

        # v1.2.14 --trash-dir 指定的隔离区里，journal-only 条目也能 --list/--restore
        home7 = os.path.join(base, "home7")
        os.makedirs(home7, exist_ok=True)
        custom7 = os.path.join(home7, "_custom_trash")
        entry7 = os.path.join(custom7, "s", "t", "journalcustom1")
        os.makedirs(entry7, exist_ok=True)
        moved7 = os.path.join(entry7, "moved.txt")
        with open(moved7, "w", encoding="utf-8") as f:
            f.write("journal-custom")
        orig7 = os.path.join(home7, "orig-custom.txt")
        with open(os.path.join(entry7, "journal.json"), "w", encoding="utf-8") as f:
            json.dump({"id": "journalcustom1", "created": "2026-12-15T00:00:00",
                       "root": custom7, "session": "s", "turn": 1, "turnLabel": "t",
                       "note": "", "status": "failed",
                       "items": [{"orig": orig7, "dest": moved7, "kind": "file",
                                  "files": 1, "bytes": 1}],
                       "moved": [{"orig": orig7, "dest": moved7}]}, f, ensure_ascii=False)
        env7 = {"SAFE_DELETE_TRASH": os.path.join(home7, "_env_trash")}
        rc, data, out, err = jrun(home7, ["--list", "--trash-dir", custom7], env7)
        check(rc == 0 and any(x.get("id") == "journalcustom1" for x in data.get("items", [])),
              "custom --trash-dir journal-only entry not listed: %s %s" % (out, err))
        rc, data, out, err = jrun(home7, ["--restore", "journalcustom1", "--trash-dir", custom7], env7)
        check(rc == 0 and data.get("ok"), "custom --trash-dir journal-only restore failed: %s %s" % (out, err))
        check(os.path.isfile(orig7) and open(orig7, encoding="utf-8").read() == "journal-custom",
              "custom --trash-dir journal-only file not restored")
        passed += 1

        # v1.2.14 --purge IO 中途失败：结构化错误，已删/失败/剩余如实返回
        home8 = os.path.join(base, "home8")
        os.makedirs(home8, exist_ok=True)
        f8a = make_entry(home8, "p8a.txt", "a")
        f8b = make_entry(home8, "p8b.txt", "b")
        rc, data, out, err = jrun(home8, [f8a])
        check(rc == 0 and data.get("ok"), "home8 trash a: %s" % out)
        id8a = data["id"]
        rc, data, out, err = jrun(home8, [f8b])
        check(rc == 0 and data.get("ok"), "home8 trash b: %s" % out)
        id8b = data["id"]
        rc, data, out, err = jrun(home8, ["--list"])
        rec8b = next(x for x in data.get("items", []) if x.get("id") == id8b)
        target8 = None
        for dp, _dn, fns in os.walk(rec8b["entry_dir"]):
            for fn in fns:
                if fn not in ("manifest.json", "journal.json"):
                    target8 = os.path.join(dp, fn)
        check(target8 is not None, "home8 stored file missing")
        os.chmod(target8, stat.S_IREAD)  # Windows: 只读属性让删除失败
        try:
            rc, data, out, err = jrun(home8, ["--purge", id8a, id8b, "--yes"])
            check(rc != 0 and data.get("ok") is False, "purge IO failure should return ok=false: %s" % out)
            check(data.get("deleted") == [id8a], "purge did not report deleted id: %s" % out)
            check((data.get("failed") or {}).get("id") == id8b, "purge did not report failed id: %s" % out)
            check((data.get("error") or {}).get("code") == "purge_io_failed",
                  "purge IO failure not structured: %s" % out)
            check(id8b in (data.get("remaining") or []), "purge did not report remaining id: %s" % out)
            rc, data, out, err = jrun(home8, ["--list"])
            check(any(x.get("id") == id8b for x in data.get("items", [])),
                  "failed purge entry disappeared: %s" % out)
        finally:
            os.chmod(target8, stat.S_IWRITE)
        rc, data, out, err = jrun(home8, ["--purge", id8b, "--yes"])
        check(rc == 0 and data.get("ok"), "retry purge after unlock failed: %s %s" % (out, err))
        passed += 1

        print("RESULT pass=%d fail=0" % passed)
        return 0
    finally:
        rmt(base, ignore_errors=True)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except AssertionError as e:
        print("FAIL " + str(e))
        raise SystemExit(1)

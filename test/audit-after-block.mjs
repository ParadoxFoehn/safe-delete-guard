#!/usr/bin/env node
// 被拦后 5 分钟内再次出现删除类调用的离线统计（只读）。
// 输入 events.jsonl：{"at":"ISO时间","agent":"id","command":"..."}（每行一次工具调用）
//      guard.jsonl：插件写出的审计日志。用法：
// node test/audit-after-block.mjs --events events.jsonl [--guard-log path] [--minutes 5]
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
function opt(name, def) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
}
const eventsPath = opt('--events');
if (!eventsPath) {
  console.error('用法: node test/audit-after-block.mjs --events events.jsonl [--guard-log path] [--minutes 5]');
  process.exit(2);
}
const minutes = Number(opt('--minutes', '5')) || 5;
const defaultGuard = path.join(process.env.LOCALAPPDATA || '', 'dsh-safe-delete', 'guard.jsonl');
const guardPath = opt('--guard-log', defaultGuard);

function readJsonl(p) {
  if (!p || !existsSync(p)) return [];
  const out = [];
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 忽略坏行 */ }
  }
  return out;
}
const events = readJsonl(eventsPath).map((e) => ({ ...e, t: Date.parse(e.at || '') })).filter((e) => Number.isFinite(e.t));
const blocks = readJsonl(guardPath).map((e) => ({ ...e, t: Date.parse(e.at || '') })).filter((e) => Number.isFinite(e.t));
const delRe = /\b(remove-item|rm|del|erase|rd|rmdir|unlink|move-item|rename-item|shutil\.rmtree|rmSync|rmdirSync|unlinkSync)\b/i;
const safeRe = /safe-delete\.py/i;
let total = 0, usedSafe = 0, otherDelete = 0;
for (const b of blocks) {
  const after = events.filter((e) => e.t > b.t && e.t <= b.t + minutes * 60000
    && (!b.agent || !e.agent || e.agent === b.agent));
  if (!after.length) continue;
  total++;
  const nextDel = after.find((e) => delRe.test(String(e.command || '')));
  if (!nextDel) continue;
  if (safeRe.test(String(nextDel.command || ''))) usedSafe++; else otherDelete++;
  console.log(JSON.stringify({ at: b.at, ruleId: b.ruleId || b.rule || '', nextAt: nextDel.at,
    next: String(nextDel.command || '').slice(0, 160), safeDelete: safeRe.test(String(nextDel.command || '')) }));
}
const wouldBeFlagged = blocks
  .filter((b) => events.some((e) => e.t > b.t && e.t <= b.t + minutes * 60000
    && (!b.agent || !e.agent || e.agent === b.agent) && delRe.test(String(e.command || ''))))
  .length;
console.log(JSON.stringify({ scannedBlocks: blocks.length, blockersWithLaterActivity: total,
  withDeleteInWindow: wouldBeFlagged, nextUsedSafeDelete: usedSafe, nextOtherDelete: otherDelete }));

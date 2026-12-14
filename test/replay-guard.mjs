#!/usr/bin/env node
// 离线重放守卫规则：读脱敏 fixture（每行 {command, toolName?, workdir?, expect?}）
// 用法：node test/replay-guard.mjs test/fixtures/replay.sanitized.jsonl [--json] [--summary]
import { readFileSync } from 'node:fs';
import { __test } from '../index.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
if (!file) {
  console.error('用法: node test/replay-guard.mjs <fixture.jsonl> [--json] [--summary]');
  process.exit(2);
}
const asJson = args.includes('--json');
const summaryOnly = args.includes('--summary');
const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
const counts = { allow: 0, warn: 0, block: 0, mismatch: 0 };
const rows = [];
for (const line of lines) {
  let row;
  try { row = JSON.parse(line); } catch { console.error('跳过非法 JSON 行: ' + line.slice(0, 80)); continue; }
  const res = __test.analyzeCommand(String(row.command || ''), {
    workdir: row.workdir || process.cwd(),
    workspaceRoot: row.workspaceRoot || row.workdir || process.cwd(),
    toolName: row.toolName || 'pwsh',
    blockFlat: true, blockInline: true, scanWrapped: true,
    reversible: 'py.cmd dsh-tools\\safe-delete.py',
  });
  const status = res ? (res.warn ? 'warn' : 'block') : 'allow';
  const out = { id: row.id || null, status, ruleId: res?.ruleId || null, label: res?.label || null,
    reason: res?.reason || null, expect: row.expect || null };
  counts[status]++;
  if (row.expect && row.expect !== status) counts.mismatch++;
  rows.push(out);
}
if (asJson) {
  console.log(JSON.stringify({ counts, rows }, null, 2));
} else if (summaryOnly) {
  console.log(JSON.stringify(counts));
} else {
  for (const r of rows) {
    const bad = r.expect && r.expect !== r.status ? '  <-- MISMATCH (expect ' + r.expect + ')' : '';
    console.log(`${r.id || '-'}\t${r.status}\t${r.ruleId || '-'}\t${r.label || ''}${bad}`);
  }
  console.log(JSON.stringify(counts));
}
if (counts.mismatch) process.exit(1);

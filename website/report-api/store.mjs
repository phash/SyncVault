import fs from 'node:fs';
import path from 'node:path';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function mkdir700(p) {
  fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  fs.chmodSync(p, 0o700); // the mode of mkdir is subject to the umask
}

function write600(p, data) {
  fs.writeFileSync(p, data, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(p, 0o600);
}

/** Stores one report under <dir>/<YYYY-MM-DD>/<id>/. Never stores an IP. Returns the report dir. */
export function storeReport(dir, id, report, date = new Date()) {
  const day = date.toISOString().slice(0, 10);
  const dayDir = path.join(dir, day);
  const target = path.join(dayDir, id);
  mkdir700(dir);
  mkdir700(dayDir);
  fs.mkdirSync(target, { mode: 0o700 }); // not recursive: EEXIST on an id collision
  fs.chmodSync(target, 0o700);
  mkdir700(path.join(target, 'items'));
  for (const it of report.items ?? []) {
    write600(path.join(target, 'items', `${it.id}.txt`), it.text);
  }
  write600(path.join(target, 'report.json'), JSON.stringify(report, null, 2));
  return target;
}

/** Removes day directories older than `days`. Anything not named YYYY-MM-DD is left alone. */
export function sweepOld(dir, days = 90, now = new Date()) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  // A day directory is kept while its day is within `days` days of today (whole days).
  const cutoffDay = new Date(now.getTime() - days * 86400_000).toISOString().slice(0, 10);
  const removed = [];
  for (const name of names) {
    if (!DAY_RE.test(name)) continue;
    if (Number.isNaN(Date.parse(`${name}T00:00:00Z`)) || name >= cutoffDay) continue;
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

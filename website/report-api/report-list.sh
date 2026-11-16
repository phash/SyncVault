#!/bin/sh
# Lists the newest 20 error reports: id, app version, first line of the description.
# Run on the VPS:  sh report-list.sh [/opt/syncvault/reports]
# Reads report.json with node inside the running container (jq may be missing on
# the host); the directory listing uses plain ls/sort. Only the container
# user (uid 1000) can read the 0600 files, hence docker exec.
# Every printed field is stripped of control characters (terminal injection).
DIR="${1:-/opt/syncvault/reports}"
find "$DIR" -mindepth 2 -maxdepth 2 -type d -name 'SV-*' 2>/dev/null \
  | sed 's|.*/\(.*/SV-.*\)|\1|' | sort -r | head -20 \
  | docker exec -i syncvault-report node -e '
const fs = require("fs");
const clean = (x) => String(x).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
for (const rel of fs.readFileSync(0, "utf8").split("\n").filter(Boolean)) {
  const id = clean(rel.split("/")[1]);
  try {
    const r = JSON.parse(fs.readFileSync("/reports/" + rel + "/report.json", "utf8"));
    const v = (r.meta && (r.meta.version || r.meta.appVersion)) || r.appVersionHeader || "?";
    console.log(id + "  " + clean(v) + "  " + clean(String(r.description).split("\n")[0].slice(0, 100)));
  } catch (e) { console.log(id + "  ?  (unreadable)"); }
}'

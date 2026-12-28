// Preload in the test CLI only. A directory can be created and removed before
// fs.watch reports either event. Record it synchronously in the child's TMPDIR.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const log = join(tmpdir(), "guard-copies.log");
fs.writeFileSync(log, "");
const create = fs.mkdtempSync;
fs.mkdtempSync = function (prefix, ...args) {
  const path = create(prefix, ...args);
  if (basename(String(prefix)).startsWith("peers-guard-")) fs.appendFileSync(log, basename(String(path)) + "\n");
  return path;
};
syncBuiltinESMExports();

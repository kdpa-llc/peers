/**
 * Contract 34. An operator can start a new exchange, never convert a populated
 * vault. This is an accident guard. OS isolation must also keep all personal
 * volumes, credentials and private network routes off the exchange host.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { ensureVaultId, readVaultId } from "./state.ts";

function requirePrivateDirectory(path: string): string {
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) {
    throw new Error("Use separate owner-only exchange directories (0700).");
  }
  return realpathSync(path);
}

export function prepareExchange(root: string, state: string): void {
  const vault = requirePrivateDirectory(root);
  const dir = requirePrivateDirectory(state);
  if ((vault + sep).startsWith(dir + sep) || (dir + sep).startsWith(vault + sep)) {
    throw new Error("The exchange needs its own state outside the vault.");
  }
  const marker = join(dir,"assistant-exchange");
  const info = lstatSync(vault,{bigint:true});
  const identity = (id: string) => JSON.stringify([id,vault,String(info.dev),String(info.ino)]) + "\n";
  if (existsSync(marker)) {
    const m = lstatSync(marker);
    const id = readVaultId(vault);
    if (!id || !m.isFile() || m.nlink !== 1 || m.size > 4096 || (m.mode & 0o077)
      || (process.getuid && m.uid !== process.getuid()) || readFileSync(marker,"utf8") !== identity(id)
      || existsSync(join(dir,"t3"))) throw new Error("This is not the original exchange and state pair.");
    return;
  }
  if (readdirSync(vault).length || readdirSync(dir).some(name => name !== "assistant-bridge.json")) {
    throw new Error("Start the exchange with a new empty folder and fresh private state.");
  }
  writeFileSync(marker,identity(ensureVaultId(vault)),{mode:0o600,flag:"wx"});
}

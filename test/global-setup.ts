import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every scratch directory of a run goes under one directory, removed when the run ends. The tests make about
// 320 of them each run and the pre-push hook runs them all, so left alone they fill the disk. The workers
// start after this and inherit the variables, which `tmpdir()` reads: TEMP and TMP on Windows, TMPDIR elsewhere.
export default async function setup(): Promise<() => Promise<void>> {
  const root = await mkdtemp(join(tmpdir(), "repokeeper-test-"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) process.env[name] = root;

  return async () => {
    try {
      // Removes a link itself, not what it points to: some tests link the real node_modules. Windows can
      // keep a file locked for a moment after the process that used it has ended, hence the retries.
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.warn(`Could not remove ${root}: ${(error as Error).message}`);
    }
  };
}

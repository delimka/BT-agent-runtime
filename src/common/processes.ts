// Start child processes in their own group and stop only that process tree.

import { type ChildProcess, type SpawnOptions, spawnSync } from 'node:child_process';

/** Spawn options that give the child its own process group, so terminateTree stops it and its descendants. */
export function newProcessGroup(): SpawnOptions {
  return { detached: true, windowsHide: true };
}

/**
 * newProcessGroup for `program`, except Windows PowerShell: started detached (no console) it exits 0 without
 * running its script, so an npm .ps1 shim never starts the CLI. taskkill /T still stops its tree.
 */
export function processGroupFor(program: string): SpawnOptions {
  const name = program.replaceAll('\\', '/').split('/').pop()!.toLowerCase();
  if (process.platform === 'win32' && ['powershell.exe', 'pwsh.exe', 'powershell', 'pwsh'].includes(name)) {
    return { windowsHide: true };
  }
  return newProcessGroup();
}

export function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Wait up to `seconds` for the child to exit; true if it did. */
export function waitForExit(child: ChildProcess, seconds: number): Promise<boolean> {
  if (exited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(exited(child));
    }, seconds * 1000);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error; // The group is already gone.
  }
}

/** Stop `child` and its descendants. `taskkill` is replaceable only so tests can make it fail. */
export async function terminateTree(child: ChildProcess, taskkill = 'taskkill'): Promise<void> {
  if (exited(child) || child.pid === undefined) return;
  if (process.platform === 'win32') {
    const result = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeout: 15000, windowsHide: true });
    const denied = result.error !== undefined || result.status !== 0;
    if (denied && !exited(child)) {
      child.kill();
      await waitForExit(child, 15);
      throw new Error('Process-tree termination was denied; inspect any descendants before retrying.');
    }
  } else {
    killGroup(child.pid, 'SIGTERM');
    await waitForExit(child, 5);
    // Descendants that ignore SIGTERM outlive a leader that exits; stop the whole group.
    killGroup(child.pid, 'SIGKILL');
  }
  await waitForExit(child, 15);
}

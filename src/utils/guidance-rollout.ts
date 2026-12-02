import { readlinkSync, realpathSync, lstatSync, fstatSync } from 'node:fs';
import { relative, resolve, sep, isAbsolute, join } from 'node:path';

export function assertOpenedInsideTree(
  fd: number,
  path: string,
  root: string,
  openedPath: (fd: number) => string = descriptor => readlinkSync(`/proc/self/fd/${descriptor}`),
): void {
  const rel = relative(resolve(root), resolve(path));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`refusing to use ${path}: not under ${root}`);
  }
  let opened: string | undefined;
  try { opened = openedPath(fd); } catch { opened = undefined; }
  if (opened !== undefined) {
    if (opened !== join(realpathSync(root), rel)) {
      throw new Error(`refusing to use ${path}: the opened file is not the one under ${root}`);
    }
    return;
  }
  const parts = rel.split(sep);
  let current = resolve(root);
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    const st = lstatSync(current);
    const leaf = i === parts.length - 1;
    if (leaf ? !st.isFile() : !st.isDirectory()) {
      throw new Error(`refusing to use ${path}: ${current} is not a ${leaf ? 'regular file' : 'directory'}`);
    }
    if (leaf) {
      const opened = fstatSync(fd);
      if (st.dev !== opened.dev || st.ino !== opened.ino) throw new Error('Rollout changed while opening');
    }
  }
}

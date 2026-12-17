import path from "node:path";

/** The two status letters and a space before the path. */
const STATUS_PREFIX = 3;

/** Paths under cwd are relative; paths elsewhere remain absolute. */
export function formatDisplayPath(absolutePath: string, cwd: string): string {
  const relative = path.relative(cwd, absolutePath);
  return relative &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
    ? relative
    : absolutePath;
}

type GitStatusRecord = {
  status: string;
  path: string;
};

/**
 * Porcelain -z rename and copy records put the destination first and the
 * original path in the next field, which is skipped.
 */
export function parseGitStatusOutput(stdout: string): GitStatusRecord[] {
  const fields = stdout.split("\0").filter(Boolean);
  const records: GitStatusRecord[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field.length <= STATUS_PREFIX) {
      continue;
    }
    const status = field.slice(0, 2);
    records.push({ status, path: field.slice(STATUS_PREFIX) });
    if (/[RC]/u.test(status)) {
      i += 1;
    }
  }
  return records;
}

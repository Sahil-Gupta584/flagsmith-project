import * as fs from 'node:fs/promises';

/**
 * Merges key-value entries into an existing `.env` file string, updating matching keys in-place
 * while preserving unrelated variables, comments, and line endings, and appending any new keys.
 */
export function mergeEnvContent(existing: string, entries: Record<string, string>): string {
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const entryKeys = Object.keys(entries);

  if (!existing) {
    return entryKeys.map((k) => `${k}=${entries[k]}`).join(eol) + eol;
  }

  const lines = existing.split(/\r?\n/);
  // Remove single trailing empty element produced by a final newline so appending stays clean
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const seen = new Set<string>();
  const updated = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      return line;
    }
    const match = line.match(/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match && Object.prototype.hasOwnProperty.call(entries, match[2])) {
      const [, prefix, key] = match;
      seen.add(key);
      return `${prefix}${key}=${entries[key]}`;
    }
    return line;
  });

  for (const key of entryKeys) {
    if (!seen.has(key)) {
      updated.push(`${key}=${entries[key]}`);
    }
  }

  return updated.join(eol) + eol;
}

/**
 * Reads an existing `.env` file (if any) and upserts the provided keys without overwriting unrelated variables.
 */
export async function upsertEnvFile(filePath: string, entries: Record<string, string>): Promise<void> {
  let existing = '';
  try {
    existing = await fs.readFile(filePath, 'utf-8');
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
  const next = mergeEnvContent(existing, entries);
  await fs.writeFile(filePath, next, 'utf-8');
}

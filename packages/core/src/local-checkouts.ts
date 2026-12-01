import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parse } from 'yaml';

const schema = `
  CREATE TABLE IF NOT EXISTS checkouts (
    workspace_root TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    manifest_path TEXT,
    url TEXT,
    checkout TEXT NOT NULL,
    common_dir TEXT NOT NULL,
    bound INTEGER NOT NULL,
    PRIMARY KEY (workspace_root, workspace_id, name)
  )
`;

interface CheckoutRegistration {
  workspace_root: string;
  workspace_id: string;
  name: string;
  manifest_path: string | null;
  url: string | null;
  checkout: string;
  common_dir: string;
  bound: number;
}

function registryPath() {
  const override = process.env.WS_LOCAL_STATE_DIR;
  const xdg = process.env.XDG_STATE_HOME;
  const directory = override ?? join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.local', 'state'), 'ws');
  return resolve(directory, 'checkouts.sqlite');
}

function workspaceLocation(workspace) {
  return realpathSync(workspace.root);
}

function readRegistrations(sql: string, ...parameters: string[]) {
  const path = registryPath();
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'checkouts'").get()) return [];
    return db.prepare(sql).all(...parameters) as unknown as CheckoutRegistration[];
  } finally {
    db.close();
  }
}

function declarationMatches(row: CheckoutRegistration, repository) {
  return repository?.name === row.name
    && (repository.path ?? null) === row.manifest_path
    && (repository.url ?? null) === row.url;
}

export function localBindings(workspace) {
  const rows = readRegistrations(
    'SELECT * FROM checkouts WHERE workspace_root = ? AND workspace_id = ? AND bound = 1',
    workspaceLocation(workspace), workspace.config.id ?? '',
  );
  return new Map(rows.filter((row) => workspace.config.repositories.some((repo) => declarationMatches(row, repo)))
    .map((row) => [row.name, row]));
}

export function registerCheckout(workspace, repository, checkout: string, commonDir: string, bound: boolean) {
  const path = registryPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(schema);
    db.prepare(`
      INSERT INTO checkouts VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_root, workspace_id, name) DO UPDATE SET
        manifest_path = excluded.manifest_path, url = excluded.url, checkout = excluded.checkout,
        common_dir = excluded.common_dir, bound = excluded.bound
    `).run(workspaceLocation(workspace), workspace.config.id ?? '', repository.name,
      repository.path ?? null, repository.url ?? null, checkout, commonDir, Number(bound));
  } finally {
    db.close();
  }
}

export function checkoutRegistrations(key: { commonDir: string } | { url: string }) {
  const rows = 'commonDir' in key
    ? readRegistrations('SELECT * FROM checkouts WHERE common_dir = ? ORDER BY workspace_root, name', key.commonDir)
    : readRegistrations('SELECT * FROM checkouts WHERE url = ? ORDER BY workspace_root, name', key.url);
  return rows.flatMap((row) => {
    let config;
    try {
      config = parse(readFileSync(join(row.workspace_root, '.workspace', 'workspace.yaml'), 'utf8'));
    } catch {
      return [];
    }
    if (!config || (config.id ?? '') !== row.workspace_id || !Array.isArray(config.repositories)
      || !config.repositories.some((repo) => declarationMatches(row, repo))) return [];
    if (!row.bound) {
      try {
        if (realpathSync(resolve(row.workspace_root, row.manifest_path)) !== row.checkout) return [];
      } catch {
        return [];
      }
    }
    return [{ ...row, workspace_name: String(config.name ?? row.workspace_root) }];
  });
}

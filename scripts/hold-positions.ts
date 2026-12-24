import { open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearHold, POSITIONS_DIR, PositionsFileSchema, type PositionsFileInput } from '../lib/ballot/positions';
import { ISSUE_IDS, type IssueId } from '../lib/issues';

interface Row { line: number; file: string; name: string; issue: string; sourceUrl: string }
interface BackupEntry { file: string; name: string; issue: IssueId; order: string[]; position: Record<string, unknown> }
interface Backup { createdAt: string; entries: BackupEntry[] }
interface FilePlan { file: string; path: string; text: string; data: PositionsFileInput }

export interface HoldRunOptions { write?: boolean; backupPath?: string }
export interface HoldRunResult {
  action: 'held' | 'released';
  written: boolean;
  positionsByParty: Record<string, number>;
  zeroPositionCandidatesByParty: Record<string, number>;
  races: { file: string; office: string; district?: string }[];
}

export class HoldPositionsError extends Error {
  constructor(public readonly problems: string[]) {
    super(problems.join('\n'));
  }
}

const issueIds = new Set<string>(ISSUE_IDS);
const canonical = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
// Files spell the two major parties several ways ("DEM", "Democrat"); count each as one.
const partyName = (party?: string) =>
  !party ? 'no party listed' : /^dem/i.test(party) ? 'Democratic' : /^rep/i.test(party) ? 'Republican' : party;
const increment = (counts: Record<string, number>, key: string) => { counts[key] = (counts[key] ?? 0) + 1; };

export function parseHoldRows(text: string): Row[] {
  const rows: Row[] = [];
  const problems: string[] = [];
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    const columns = line.split('\t');
    if (columns.length !== 4) {
      problems.push(`row ${index + 1}: expected 4 columns, found ${columns.length}`);
      continue;
    }
    if (!/^[^/\\]+\.json$/.test(columns[0]) || columns[0].startsWith('_')) {
      problems.push(`row ${index + 1}: file must be a plain JSON basename`);
      continue;
    }
    rows.push({ line: index + 1, file: columns[0], name: columns[1], issue: columns[2], sourceUrl: columns[3] });
  }
  if (!rows.length) problems.push('no rows');
  const seen = new Map<string, number>();
  for (const row of rows) {
    const key = JSON.stringify([row.file, row.name, row.issue]);
    const first = seen.get(key);
    if (first) problems.push(`row ${row.line}: duplicate of row ${first}`);
    else seen.set(key, row.line);
  }
  if (problems.length) throw new HoldPositionsError(problems);
  return rows;
}

async function readPlans(dir: string, files: string[], problems: string[]): Promise<Map<string, FilePlan>> {
  const plans = new Map<string, FilePlan>();
  for (const file of [...new Set(files)]) {
    if (!/^[^/\\]+\.json$/.test(file) || file.startsWith('_')) {
      problems.push(`${file || '<empty file>'}: file must be a plain JSON basename`);
      continue;
    }
    const filePath = path.join(dir, file);
    let text: string;
    let raw: unknown;
    try {
      text = await readFile(filePath, 'utf8');
      raw = JSON.parse(text);
    } catch {
      problems.push(`${file}: file is missing or invalid JSON`);
      continue;
    }
    if (text !== canonical(raw)) problems.push(`${file}: current text is not canonical JSON`);
    const parsed = PositionsFileSchema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) problems.push(`${file}: ${issue.path.join('.') || '<root>'}: ${issue.message}`);
      continue;
    }
    plans.set(file, { file, path: filePath, text, data: raw as PositionsFileInput });
  }
  return plans;
}

function validateResult(plans: Map<string, FilePlan>, problems: string[]): void {
  for (const plan of plans.values()) {
    const parsed = PositionsFileSchema.safeParse(plan.data);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) problems.push(`${plan.file}: resulting ${issue.path.join('.') || '<root>'}: ${issue.message}`);
    }
  }
}

function resultFor(action: 'held' | 'released', written: boolean, plans: Map<string, FilePlan>, affected: { party?: string; becameEmpty: boolean }[]): HoldRunResult {
  const positionsByParty: Record<string, number> = {};
  const zeroPositionCandidatesByParty: Record<string, number> = {};
  for (const item of affected) increment(positionsByParty, partyName(item.party));
  for (const item of affected.filter((entry) => entry.becameEmpty)) increment(zeroPositionCandidatesByParty, partyName(item.party));
  return {
    action,
    written,
    positionsByParty,
    zeroPositionCandidatesByParty,
    races: [...plans.values()].map(({ file, data }) => ({ file, office: data.office, ...(data.district ? { district: data.district } : {}) })),
  };
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function checkedBackupPath(backupPath: string): Promise<string> {
  const resolved = path.resolve(backupPath);
  let parent: string;
  try {
    parent = await realpath(path.dirname(resolved));
  } catch {
    throw new HoldPositionsError(['backup parent does not exist']);
  }
  const target = path.join(parent, path.basename(resolved));
  const repoRoot = await realpath(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const cwd = await realpath(process.cwd());
  if (isInside(target, repoRoot) || isInside(target, cwd)) throw new HoldPositionsError(['backup must be outside the repo and current working directory']);
  return target;
}

async function writePlans(plans: Map<string, FilePlan>): Promise<void> {
  for (const plan of plans.values()) {
    const temp = `${plan.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, canonical(plan.data), { flag: 'wx', mode: (await stat(plan.path)).mode });
      await rename(temp, plan.path);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }
}

export async function holdPositions(dir: string, rowsText: string, options: HoldRunOptions = {}): Promise<HoldRunResult> {
  const rows = parseHoldRows(rowsText);
  const problems: string[] = [];
  const plans = await readPlans(dir, rows.map((row) => row.file), problems);
  const backupEntries: BackupEntry[] = [];
  const affected: { party?: string; becameEmpty: boolean }[] = [];
  const originalOrders = new Map<string, string[]>();
  const affectedChoices = new Map<PositionsFileInput['choices'][number], string | undefined>();

  for (const row of rows) {
    const plan = plans.get(row.file);
    if (!plan) continue;
    if (!issueIds.has(row.issue)) {
      problems.push(`row ${row.line}: unknown issue id`);
      continue;
    }
    const id = row.issue as IssueId;
    const matches = plan.data.choices.filter((choice) => choice.name === row.name && choice.stances?.[id]);
    if (matches.length !== 1) {
      problems.push(`row ${row.line}: expected exactly one matching choice with that stance`);
      continue;
    }
    const choice = matches[0];
    const position = choice.stances[id]! as unknown as Record<string, unknown>;
    if (position.sourceUrl !== row.sourceUrl) {
      problems.push(`row ${row.line}: source URL does not match`);
      continue;
    }
    const choiceKey = JSON.stringify([row.file, row.name]);
    const order = originalOrders.get(choiceKey) ?? Object.keys(choice.stances);
    originalOrders.set(choiceKey, order);
    backupEntries.push({ file: row.file, name: row.name, issue: id, order: [...order], position });
    delete choice.stances[id];
    choice.held = { ...choice.held, [id]: { reason: 'source-changed', sourceUrl: row.sourceUrl } };
    affected.push({ party: choice.party, becameEmpty: false });
    affectedChoices.set(choice, choice.party);
  }
  validateResult(plans, problems);
  if (problems.length) throw new HoldPositionsError(problems);

  for (const [choice, party] of affectedChoices) {
    if (Object.keys(choice.stances!).length) continue;
    const item = affected.find((entry) => entry.party === party && !entry.becameEmpty);
    if (item) item.becameEmpty = true;
  }

  if (options.write) {
    if (!options.backupPath) throw new HoldPositionsError(['--write requires --backup']);
    const backupPath = await checkedBackupPath(options.backupPath);
    const handle = await open(backupPath, 'wx').catch((error: NodeJS.ErrnoException) => {
      throw new HoldPositionsError([error.code === 'EEXIST' ? 'backup already exists' : 'could not create backup']);
    });
    try {
      const backup: Backup = { createdAt: new Date().toISOString(), entries: backupEntries };
      await handle.writeFile(canonical(backup));
    } finally {
      await handle.close();
    }
    await writePlans(plans);
  }
  return resultFor('held', !!options.write, plans, affected);
}

function parseBackup(value: unknown): Backup | null {
  if (!value || typeof value !== 'object') return null;
  const backup = value as Partial<Backup>;
  if (typeof backup.createdAt !== 'string' || !Array.isArray(backup.entries)) return null;
  for (const entry of backup.entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.file !== 'string' || typeof entry.name !== 'string' || !issueIds.has(entry.issue) || !Array.isArray(entry.order) || !entry.position || typeof entry.position !== 'object') return null;
  }
  return backup as Backup;
}

export async function releasePositions(dir: string, backupPath: string, rowsText?: string, options: Omit<HoldRunOptions, 'backupPath'> = {}): Promise<HoldRunResult> {
  const problems: string[] = [];
  let backup: Backup | null = null;
  try {
    backup = parseBackup(JSON.parse(await readFile(backupPath, 'utf8')));
  } catch {}
  if (!backup) throw new HoldPositionsError(['backup is missing or invalid']);
  const rows = rowsText === undefined ? undefined : parseHoldRows(rowsText);
  const selected: BackupEntry[] = [];

  if (rows) {
    const used = new Set<number>();
    for (const row of rows) {
      const matches = backup.entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.file === row.file && entry.name === row.name && entry.issue === row.issue && entry.position.sourceUrl === row.sourceUrl);
      if (matches.length !== 1 || used.has(matches[0]?.index ?? -1)) problems.push(`row ${row.line}: matching backup entry not found`);
      else { selected.push(matches[0].entry); used.add(matches[0].index); }
    }
  } else {
    selected.push(...backup.entries);
    if (!selected.length) problems.push('backup has no entries');
  }

  const plans = await readPlans(dir, selected.map((entry) => entry.file), problems);
  const affected: { party?: string; becameEmpty: boolean }[] = [];
  for (const entry of selected) {
    const plan = plans.get(entry.file);
    if (!plan) continue;
    const matches = plan.data.choices.filter((choice) => choice.name === entry.name && choice.held?.[entry.issue]);
    const choice = matches.length === 1 ? matches[0] : undefined;
    const held = choice?.held?.[entry.issue];
    if (!choice || !held || held.sourceUrl !== entry.position.sourceUrl || choice.stances[entry.issue]) {
      problems.push(`${entry.file} / ${entry.name} / ${entry.issue}: position is not held with the backup source URL`);
      continue;
    }
    const merged = { ...choice.stances, [entry.issue]: entry.position };
    const restored: typeof choice.stances = {};
    for (const id of entry.order) if (id in merged) restored[id as IssueId] = merged[id as IssueId];
    for (const [id, stance] of Object.entries(merged)) if (!(id in restored)) restored[id as IssueId] = stance;
    choice.stances = restored;
    clearHold(choice, entry.issue);
    affected.push({ party: choice.party, becameEmpty: false });
  }
  validateResult(plans, problems);
  if (problems.length) throw new HoldPositionsError(problems);
  if (options.write) await writePlans(plans);
  return resultFor('released', !!options.write, plans, affected);
}

export function formatHoldResult(result: HoldRunResult): string {
  const mode = result.written ? 'Written' : 'Dry run';
  const counts = (values: Record<string, number>) => Object.entries(values).map(([party, count]) => `${party}: ${count}`).join(', ') || 'none';
  const races = result.races.map((race) => `${race.file}: ${race.office}${race.district ? `, ${race.district}` : ''}`).join('\n');
  return `${mode}: ${result.action} positions by party: ${counts(result.positionsByParty)}\nCandidates ending with no positions by party: ${counts(result.zeroPositionCandidatesByParty)}\nRaces touched (${result.races.length}):${races ? `\n${races}` : ' none'}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const release = args.includes('--release');
  const write = args.includes('--write');
  const backupAt = args.indexOf('--backup');
  const backupPath = backupAt >= 0 ? args[backupAt + 1] : undefined;
  const positional = args.filter((arg, index) => !arg.startsWith('--') && (backupAt < 0 || index !== backupAt + 1));
  if (args.some((arg) => arg.startsWith('--') && !['--release', '--write', '--backup'].includes(arg)) || positional.length > 1 || backupAt >= 0 && !backupPath) {
    throw new Error('Usage: node --import tsx scripts/hold-positions.ts <rows.tsv> [--write --backup <path>]\n       node --import tsx scripts/hold-positions.ts --release --backup <path> [rows.tsv] [--write]');
  }
  if (release) {
    if (!backupPath) throw new Error('--release requires --backup');
    const rowsText = positional[0] ? await readFile(positional[0], 'utf8') : undefined;
    console.log(formatHoldResult(await releasePositions(POSITIONS_DIR, backupPath, rowsText, { write })));
  } else {
    if (!positional[0]) throw new Error('hold mode requires rows.tsv');
    const rowsText = await readFile(positional[0], 'utf8');
    console.log(formatHoldResult(await holdPositions(POSITIONS_DIR, rowsText, { write, backupPath })));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

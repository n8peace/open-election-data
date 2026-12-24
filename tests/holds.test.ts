import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { clearHold, loadPositions, PositionsFileSchema } from '../lib/ballot/positions';
import { HoldPositionsError, formatHoldResult, holdPositions, releasePositions } from '../scripts/hold-positions';

const madeUpQuote = 'q'.repeat(16);
const stance = (sourceUrl = 'https://example.test/source') => ({
  toward: 'building more housing',
  strength: 'lean',
  text: 'A made-up sourced position.',
  quote: madeUpQuote,
  sourceUrl,
});
const taxStance = { ...stance(), toward: 'lower taxes', text: 'A made-up tax position.' };
const fileData = () => ({
  office: 'Mayor',
  district: 'District 1',
  issues: ['housing', 'tax'],
  choices: [
    { name: 'Alex Example', party: 'Example Party', stances: { housing: stance(), tax: taxStance } },
    { name: 'No Party', stances: { housing: stance('https://example.test/other') } },
  ],
  checkedAt: '2026-12-23',
  reviewed: false,
});
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const row = (issue = 'housing', sourceUrl = 'https://example.test/source') => `race.json\tAlex Example\t${issue}\t${sourceUrl}\n`;

let roots: string[] = [];
async function setup(data: unknown = fileData()) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'holds-test-'));
  roots.push(root);
  const dir = path.join(root, 'positions');
  await mkdir(dir);
  await writeFile(path.join(dir, 'race.json'), json(data));
  return { root, dir, file: path.join(dir, 'race.json'), backup: path.join(root, 'backup.json') };
}

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots = [];
});

describe('held schema', () => {
  it('accepts a held issue and clearHold removes an empty held object', () => {
    const data = fileData();
    const choice = data.choices[0] as typeof data.choices[0] & { held?: Record<string, unknown> };
    Reflect.deleteProperty(choice.stances, 'housing');
    choice.held = { housing: { reason: 'source-changed', sourceUrl: 'https://example.test/source' } };
    expect(PositionsFileSchema.safeParse(data).success).toBe(true);
    clearHold(choice, 'housing');
    expect(choice).not.toHaveProperty('held');
  });

  it.each([
    ['missing sourceUrl', { reason: 'source-changed' }],
    ['other reason', { reason: 'other', sourceUrl: 'https://example.test/source' }],
    ['unknown issue', { unknown: { reason: 'source-changed', sourceUrl: 'https://example.test/source' } }],
    ['extra stance keys', { housing: { reason: 'source-changed', sourceUrl: 'https://example.test/source', side: 'x', claim: 'x', quote: madeUpQuote } }],
    ['non-http URL', { housing: { reason: 'source-changed', sourceUrl: 'ftp://example.test/source' } }],
  ])('rejects %s', (_name, held) => {
    const data = fileData() as ReturnType<typeof fileData> & { choices: ({ held?: unknown } & ReturnType<typeof fileData>['choices'][number])[] };
    Reflect.deleteProperty(data.choices[0].stances, 'housing');
    data.choices[0].held = held;
    expect(PositionsFileSchema.safeParse(data).success).toBe(false);
  });

  it('rejects overlap and held issues outside contest issues with named messages', () => {
    const overlap = fileData() as ReturnType<typeof fileData> & { choices: ({ held?: unknown } & ReturnType<typeof fileData>['choices'][number])[] };
    overlap.choices[0].held = { housing: { reason: 'source-changed', sourceUrl: 'https://example.test/source' } };
    const overlapResult = PositionsFileSchema.safeParse(overlap);
    expect(overlapResult.success).toBe(false);
    if (!overlapResult.success) expect(overlapResult.error.issues[0].message).toContain('Alex Example: housing');

    const outside = fileData() as ReturnType<typeof fileData> & { choices: ({ held?: unknown } & ReturnType<typeof fileData>['choices'][number])[] };
    outside.issues = ['tax'];
    Reflect.deleteProperty(outside.choices[0].stances, 'housing');
    outside.choices[0].held = { housing: { reason: 'source-changed', sourceUrl: 'https://example.test/source' } };
    const outsideResult = PositionsFileSchema.safeParse(outside);
    expect(outsideResult.success).toBe(false);
    if (!outsideResult.success) expect(outsideResult.error.issues[0].message).toContain('Alex Example: held issue housing');
  });
});

describe('loadPositions', () => {
  it('passes held through unchanged and reports every invalid file', async () => {
    const { dir } = await setup();
    const held = fileData() as ReturnType<typeof fileData> & { choices: ({ held?: unknown } & ReturnType<typeof fileData>['choices'][number])[] };
    Reflect.deleteProperty(held.choices[0].stances, 'housing');
    held.choices[0].held = { housing: { reason: 'source-changed', sourceUrl: 'https://example.test/source' } };
    await writeFile(path.join(dir, 'race.json'), json(held));
    const loaded = await loadPositions(dir);
    expect(loaded.get('race')).toEqual(held);

    await writeFile(path.join(dir, 'bad-a.json'), '{}\n');
    await writeFile(path.join(dir, 'bad-b.json'), '{');
    await expect(loadPositions(dir)).rejects.toThrow(/bad-a\.json[\s\S]*bad-b\.json/);
  });
});

describe('holdPositions', () => {
  it('dry runs without changing the file and reports party, empty candidates, and races', async () => {
    const data = fileData();
    delete data.choices[0].stances.tax;
    const { dir, file } = await setup(data);
    const before = await readFile(file, 'utf8');
    const result = await holdPositions(dir, row());
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(result.positionsByParty).toEqual({ 'Example Party': 1 });
    expect(result.zeroPositionCandidatesByParty).toEqual({ 'Example Party': 1 });
    expect(result.races).toEqual([{ file: 'race.json', office: 'Mayor', district: 'District 1' }]);
    expect(formatHoldResult(result)).toContain('Dry run');
  });

  it('uses the no-party label in position and zero-position counts', async () => {
    const data = fileData();
    Reflect.deleteProperty(data.choices[0].stances, 'tax');
    const { dir } = await setup(data);
    const rows = row() + `race.json\tNo Party\thousing\thttps://example.test/other\n`;
    const result = await holdPositions(dir, rows);
    expect(result.positionsByParty).toEqual({ 'Example Party': 1, 'no party listed': 1 });
    expect(result.zeroPositionCandidatesByParty).toEqual({ 'Example Party': 1, 'no party listed': 1 });
  });

  it.each([
    ['wrong columns', 'race.json\tAlex Example\thousing\n'],
    ['path instead of basename', `sub/race.json\tAlex Example\thousing\thttps://example.test/source\n`],
    ['underscore file', `_race.json\tAlex Example\thousing\thttps://example.test/source\n`],
    ['missing file', `missing.json\tAlex Example\thousing\thttps://example.test/source\n`],
    ['wrong choice', `race.json\tOther\thousing\thttps://example.test/source\n`],
    ['wrong issue', `race.json\tAlex Example\tenergy\thttps://example.test/source\n`],
    ['unknown issue', `race.json\tAlex Example\tunknown\thttps://example.test/source\n`],
    ['wrong source', `race.json\tAlex Example\thousing\thttps://example.test/wrong\n`],
    ['duplicate', row() + row()],
    ['no rows', '\n\r\n'],
  ])('refuses %s without changing files', async (_name, rows) => {
    const { dir, file } = await setup();
    const before = await readFile(file, 'utf8');
    await expect(holdPositions(dir, rows)).rejects.toBeInstanceOf(HoldPositionsError);
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('lists all bad rows', async () => {
    const { dir } = await setup();
    await expect(holdPositions(dir, `race.json\tOther\thousing\thttps://example.test/source\nrace.json\tAlex Example\ttax\thttps://example.test/wrong\n`)).rejects.toThrow(/row 1[\s\S]*row 2/);
  });

  it('refuses ambiguous choices, noncanonical files, and invalid results', async () => {
    const ambiguous = fileData();
    (ambiguous.choices as unknown[]).push({ ...ambiguous.choices[0], stances: { ...ambiguous.choices[0].stances } });
    const a = await setup(ambiguous);
    await expect(holdPositions(a.dir, row())).rejects.toThrow('exactly one');

    const b = await setup();
    await writeFile(b.file, JSON.stringify(fileData()));
    await expect(holdPositions(b.dir, row())).rejects.toThrow('canonical');

    const invalid = fileData();
    invalid.choices[0].stances.housing = stance('ftp://example.test/source');
    const c = await setup(invalid);
    await expect(holdPositions(c.dir, row('housing', 'ftp://example.test/source'))).rejects.toThrow('resulting');
  });

  it('writes a full backup before moving positions', async () => {
    const { dir, file, backup } = await setup();
    const result = await holdPositions(dir, row(), { write: true, backupPath: backup });
    const data = JSON.parse(await readFile(file, 'utf8'));
    const saved = JSON.parse(await readFile(backup, 'utf8'));
    expect(data.choices[0].stances).not.toHaveProperty('housing');
    expect(data.choices[0].held.housing).toEqual({ reason: 'source-changed', sourceUrl: 'https://example.test/source' });
    expect(saved.entries[0]).toMatchObject({ file: 'race.json', name: 'Alex Example', issue: 'housing', order: ['housing', 'tax'], position: stance() });
    expect(result.written).toBe(true);
  });

  it('refuses missing, inside-repo, and existing backups without changing data', async () => {
    const { dir, file, backup } = await setup();
    const before = await readFile(file, 'utf8');
    await expect(holdPositions(dir, row(), { write: true })).rejects.toThrow('--backup');
    await expect(holdPositions(dir, row(), { write: true, backupPath: path.join(process.cwd(), 'backup.json') })).rejects.toThrow('outside');
    await writeFile(backup, 'existing');
    await expect(holdPositions(dir, row(), { write: true, backupPath: backup })).rejects.toThrow('exists');
    expect(await readFile(file, 'utf8')).toBe(before);
  });
});

describe('releasePositions', () => {
  it('round trips byte-identically when two issues are released separately', async () => {
    const { dir, file, backup } = await setup();
    const before = await readFile(file, 'utf8');
    const rows = row('tax') + row('housing');
    await holdPositions(dir, rows, { write: true, backupPath: backup });
    await releasePositions(dir, backup, row('housing'), { write: true });
    await releasePositions(dir, backup, row('tax'), { write: true });
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(JSON.parse(await readFile(backup, 'utf8')).entries).toHaveLength(2);
  });

  it('releases all entries and leaves dry runs unchanged', async () => {
    const { dir, file, backup } = await setup();
    const before = await readFile(file, 'utf8');
    await holdPositions(dir, row(), { write: true, backupPath: backup });
    const held = await readFile(file, 'utf8');
    const dry = await releasePositions(dir, backup);
    expect(dry.positionsByParty).toEqual({ 'Example Party': 1 });
    expect(await readFile(file, 'utf8')).toBe(held);
    await releasePositions(dir, backup, undefined, { write: true });
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('refuses missing backup entries and changed holds without changing data', async () => {
    const { dir, file, backup } = await setup();
    await holdPositions(dir, row(), { write: true, backupPath: backup });
    const held = await readFile(file, 'utf8');
    await expect(releasePositions(dir, backup, row('tax'))).rejects.toThrow('backup entry');
    const data = JSON.parse(held);
    data.choices[0].held.housing.sourceUrl = 'https://example.test/changed';
    await writeFile(file, json(data));
    const changed = await readFile(file, 'utf8');
    await expect(releasePositions(dir, backup)).rejects.toThrow('not held');
    expect(await readFile(file, 'utf8')).toBe(changed);
  });
});

describe('command line', () => {
  // The CLI reads data/positions under the current directory, so run it from a temp one.
  it('reads the rows file given without --backup, and counts party spellings together', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'holds-cli-'));
    roots.push(root);
    const dir = path.join(root, 'data', 'positions');
    await mkdir(dir, { recursive: true });
    const data = fileData();
    data.choices[0].party = 'DEM';
    data.choices[1].party = 'Democrat';
    await writeFile(path.join(dir, 'race.json'), json(data));
    const rows = path.join(root, 'rows.tsv');
    await writeFile(rows, row() + 'race.json\tNo Party\thousing\thttps://example.test/other\n');
    const tsx = import.meta.resolve('tsx');
    const script = path.resolve('scripts/hold-positions.ts');
    const out = execFileSync(process.execPath, ['--import', tsx, script, rows], { cwd: root, encoding: 'utf8' });
    expect(out).toContain('Dry run: held positions by party: Democratic: 2');
    expect(out).not.toContain(madeUpQuote);
    expect(await readFile(path.join(dir, 'race.json'), 'utf8')).toBe(json(data));
  });
});

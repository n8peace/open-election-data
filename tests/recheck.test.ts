// The whole report path with a stand-in AI and a stand-in GitHub: a real temporary git repo, the
// real consensus rules, and the same three steps the workflow runs (queue, recheck, sweep).
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runAgent = vi.fn();
vi.mock('../lib/research/agent', () => ({ runAgent: (o: unknown) => runAgent(o), modelFor: () => 'stand-in' }));
import { PositionsFileSchema, withoutHeldPositions } from '../lib/ballot/positions';
import { recheck } from '../scripts/recheck';
import { alert, needsPerson, queue, sweep, type Issue } from '../scripts/recheck-queue';

// --- stand-in GitHub ---
type Fake = Issue & { comments: string[] };
let issues: Map<number, Fake>;
let dispatched: number;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
let pings: { url: string; method: string; body?: string }[];
let spookyDown: boolean;
const PING = 'https://spooky.invalid/ping';
async function fakeFetch(input: string | URL | Request, init: RequestInit = {}) {
  const url = new URL(String(input));
  if (url.hostname === 'spooky.invalid') {
    if (spookyDown) throw new TypeError(`fetch failed: ${url}`);
    pings.push({ url: url.href, method: init.method ?? 'GET', ...(init.body ? { body: String(init.body) } : {}) });
    return json({ ok: true });
  }
  const route = url.pathname.replace('/repos/n8peace/open-election-data', '');
  const method = init.method ?? 'GET';
  const body = init.body ? JSON.parse(String(init.body)) : {};
  if (route === '/issues') return json([...issues.values()].filter((i) => i.state === 'open'));
  if (route === '/labels') return json({}, 201);
  if (route === '/actions/workflows/publish.yml/dispatches') { dispatched++; return new Response(null, { status: 204 }); }
  const [, n, rest = ''] = /^\/issues\/(\d+)\/?(.*)$/.exec(route)!;
  const issue = issues.get(Number(n))!;
  if (!rest && method === 'PATCH') issue.state = body.state;
  else if (rest === 'comments') issue.comments.push(body.body);
  else if (rest === 'labels') issue.labels.push(...body.labels.map((name: string) => ({ name })));
  else if (rest.startsWith('labels/')) issue.labels = issue.labels.filter((l) => l.name !== rest.slice('labels/'.length));
  return json(issue);
}

function file(number: number, report: object, labels = ['claim-report']) {
  const body = `A voter reported a problem.\n\n> words\n\n\`\`\`json plainballot-report\n${JSON.stringify(report)}\n\`\`\``;
  issues.set(number, { number, title: 'Report: something', body, state: 'open', labels: labels.map((name) => ({ name })), comments: [] });
}
const names = (n: number) => issues.get(n)!.labels.map((l) => l.name).sort();

// --- research files in a temporary repo with its own "origin" ---
const URL_OLD = 'https://example.org/old';
const old = { toward: 'protecting access', strength: 'strong', text: 'Said abortion should stay legal.', quote: 'keep abortion legal for everyone', sourceUrl: URL_OLD, agreement: '3/3' };
const contest = (name: string, stances: object) => ({
  office: 'Controller', district: 'CA', issues: ['abortion', 'tax'],
  choices: [{ name, stances }], checkedAt: '2026-12-01', reviewed: false,
});
const AT = 'data/positions/controller-ca.json';
const report = { contestId: 'controller-ca', office: 'Controller CA', candidate: 'Malia M. Cohen', issue: 'abortion' };

let tmp: string;
let origin: string;
let clones = 0;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd, encoding: 'utf8' });
/** A fresh checkout of main, as each workflow job gets. */
function checkout() {
  const dir = path.join(tmp, `job-${++clones}`);
  git(tmp, 'clone', '-q', origin, dir);
  return dir;
}
const published = () => git(origin, 'show', `main:${AT}`);
const choice = () => JSON.parse(published()).choices[0];
const commits = () => Number(git(origin, 'rev-list', '--count', 'main'));

beforeEach(async () => {
  issues = new Map();
  dispatched = 0;
  pings = [];
  spookyDown = false;
  vi.stubEnv('SPOOKY_PING_REPORTS', PING);
  runAgent.mockReset();
  vi.stubGlobal('fetch', fakeFetch);
  vi.stubEnv('GITHUB_API_URL', 'https://github.invalid');
  vi.stubEnv('GITHUB_REPOSITORY', 'n8peace/open-election-data');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  tmp = await mkdtemp(path.join(os.tmpdir(), 'recheck-test-'));
  origin = path.join(tmp, 'origin.git');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = path.join(tmp, 'seed');
  git(tmp, 'clone', '-q', origin, seed);
  await mkdir(path.join(seed, 'data/positions'), { recursive: true });
  await writeFile(path.join(seed, AT), JSON.stringify(contest('Malia M. Cohen', { abortion: old }), null, 2) + '\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

/** What the workflow does. */
async function workflow() {
  const listed = await queue();
  for (const n of listed) await recheck(n, { root: checkout(), publish: true }).catch(() => undefined);
  await sweep(listed);
  await alert();
  return listed;
}

const found = (pos: number) => ({ abortion: { pos, text: 'Said something new about abortion.', quote: 'a new quote about abortion law', sourceUrl: 'https://example.org/new' } });
const agentsSay = (...answers: object[]) => runAgent.mockImplementation(async ({ run }: { run: number }) => answers[run % answers.length]);

function expectForPerson(n: number, why: string) {
  const issue = issues.get(n)!;
  expect(issue.state).toBe('open');
  expect(names(n)).toEqual(['claim-report', 'needs-person']);
  expect(issue.comments).toHaveLength(1);
  expect(issue.comments[0]).toContain(why);
  expect(issue.comments[0]).toContain('This report needs a person. It stays open.');
  expect(issue.comments[0]).not.toContain('@');
}
function expectClosed(n: number, why: string) {
  expect(issues.get(n)!.state).toBe('closed');
  expect(names(n)).toEqual(['claim-report', 'rechecked']);
  expect(issues.get(n)!.comments).toHaveLength(1);
  expect(issues.get(n)!.comments[0]).toContain(why);
  expect(issues.get(n)!.comments[0]).not.toContain('@');
}
const expectUntouched = () => { expect(commits()).toBe(1); expect(choice().stances.abortion).toEqual(old); expect(choice().held).toBeUndefined(); };
function expectHeld(reason: string) {
  expect(choice().stances).toEqual({});
  expect(choice().held).toEqual({ abortion: { reason, sourceUrl: URL_OLD, position: old } });
  const data = PositionsFileSchema.parse(JSON.parse(published()));
  expect(withoutHeldPositions(JSON.parse(published())).choices[0].held).toEqual({ abortion: { reason, sourceUrl: URL_OLD } });
  expect(data.choices[0].held?.abortion?.reason).toBe(reason);
  expect(dispatched).toBe(1);
}

describe('each kind of report', () => {
  it.each([
    ['who is on the ballot', { ...report, issue: 'roster', candidate: undefined }, 'This report is about who is on the ballot. No automatic recheck runs for that.'],
    ['something else', { ...report, issue: 'other' }, 'This report is about something other than one position. No automatic recheck runs for that.'],
    ['a February race with no research', { ...report, contestId: 'mayor-chicago', office: 'Mayor', district: 'Chicago' }, 'We have no research for **Mayor** yet, so there is nothing to recheck.'],
    ['candidate not found', { ...report, candidate: 'Nobody Here' }, 'We could not find Nobody Here in our research for **Controller**, so no recheck ran.'],
  ])('%s: goes to a person without running agents', async (_, r, why) => {
    file(1, r);
    await workflow();
    expectForPerson(1, why);
    expectUntouched();
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('agents agree with us: closes, changes nothing', async () => {
    file(1, report);
    agentsSay(found(-2));
    await workflow();
    expectClosed(1, 'The recheck agrees with what we had, so nothing changes.');
    expectUntouched();
    expect(dispatched).toBe(0);
  });

  it('agents agree on a correction: publishes and closes', async () => {
    file(1, report);
    agentsSay(found(2));
    await workflow();
    expectClosed(1, 'The recheck changed this position.\n\nThe change is saved. It shows on the site after the next data update.');
    expect(choice().stances.abortion).toMatchObject({ toward: 'restricting abortion', sourceUrl: 'https://example.org/new' });
    expect(choice().held).toBeUndefined();
    expect(dispatched).toBe(1);
  });

  it('agents split: holds the position, keeps it, and asks a person', async () => {
    file(1, report);
    agentsSay(found(-2), found(2));
    await workflow();
    expectForPerson(1, '- After: the agents did not agree.\n\nWe put the position under review.');
    expectHeld('agents-disagreed');
  });

  it('agents find no source: holds the position, keeps it, and asks a person', async () => {
    file(1, report);
    agentsSay({});
    await workflow();
    expectForPerson(1, '- After: the agents found no source (0/3 found one).\n\nWe put the position under review.');
    expectHeld('no-source-found');
  });

  it('a second report on a held position leaves the hold as it is', async () => {
    agentsSay({});
    file(1, report);
    await workflow();
    file(2, report);
    await workflow();
    expectForPerson(2, 'This position was already on hold, and this recheck did not settle it, so the hold stays.');
    expectHeld('no-source-found');
  });

  it('a confirmed source later replaces a hold', async () => {
    agentsSay({});
    file(1, report);
    await workflow();
    agentsSay(found(-2));
    file(2, report);
    await workflow();
    expectClosed(2, 'on hold because an earlier recheck found no source');
    expect(choice().held).toBeUndefined();
    expect(choice().stances.abortion.sourceUrl).toBe('https://example.org/new');
  });

  it('nothing on file and nothing found: a person looks, the file is untouched', async () => {
    file(1, { ...report, issue: 'tax' });
    agentsSay({});
    await workflow();
    expectForPerson(1, 'We had no position on file, so it stays blank.');
    expectUntouched();
  });

  it('the AI crashes: open, marked, and nothing changed', async () => {
    file(1, report);
    runAgent.mockRejectedValue(new Error('down'));
    await workflow();
    expectForPerson(1, 'The automatic recheck did not finish.');
    expectUntouched();
  });

  it('a report that cannot be read goes to a person', async () => {
    file(1, report);
    issues.get(1)!.body = 'no block';
    await workflow();
    expectForPerson(1, 'The automatic recheck did not finish.');
  });

  it('filed without the label: no paid recheck, but a person is told', async () => {
    file(1, report, []);
    await workflow();
    expect(issues.get(1)!.state).toBe('open');
    expect(names(1)).toEqual(['needs-person']);
    expect(issues.get(1)!.comments[0]).toContain('no automatic recheck ran');
    expect(runAgent).not.toHaveBeenCalled();
    expectUntouched();
  });
});

describe('the line', () => {
  it('handles three reports that arrive together, oldest first, each once', async () => {
    file(1, report);
    file(2, { ...report, issue: 'roster' });
    file(3, { ...report, issue: 'tax' });
    agentsSay({ ...found(2), tax: { pos: -1, text: 'Said taxes should go down.', quote: 'taxes should go down', sourceUrl: 'https://example.org/t' } });
    expect(await workflow()).toEqual([1, 2, 3]);
    expectClosed(1, 'The recheck changed this position.');
    expectForPerson(2, 'who is on the ballot');
    expectClosed(3, 'The recheck changed this position.');
    expect(Object.keys(choice().stances).sort()).toEqual(['abortion', 'tax']);
    expect(commits()).toBe(3);
    expect(await workflow()).toEqual([]);
    expect(issues.get(1)!.comments).toHaveLength(1);
  });

  /** Starts a recheck that never returns, as when a runner is lost or times out. */
  async function die(n: number) {
    runAgent.mockImplementation(() => new Promise(() => undefined));
    void recheck(n, { root: checkout(), publish: true });
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalled());
  }

  it('a run that dies partway is flagged by the step after it', async () => {
    file(1, report);
    const listed = await queue();
    await die(1);
    expect(names(1)).toEqual(['claim-report', 'rechecking']);
    await sweep(listed);
    expectForPerson(1, 'The automatic recheck did not finish.');
    expectUntouched();
  });

  it('if that step dies too, the next run flags it and still handles the rest', async () => {
    file(1, report);
    await die(1);
    file(2, { ...report, issue: 'other' });
    expect(await workflow()).toEqual([2]);
    expectForPerson(1, 'The automatic recheck did not finish.');
    expectForPerson(2, 'something other than one position');
  });
});

describe('the alert', () => {
  const failing = (n: number) => ({ url: `${PING}?status=fail`, method: 'POST', body: `Reports waiting for a person: ${n}` });
  const ok = { url: PING, method: 'GET' };

  it('fails while reports wait, sends only the number, and recovers when none do', async () => {
    file(1, { ...report, issue: 'other' });
    file(2, { ...report, issue: 'roster' });
    await workflow();
    expect(pings).toEqual([failing(2)]);
    await workflow(); // the scheduled run, nothing new: still failing
    expect(pings[1]).toEqual(failing(2));
    issues.get(1)!.state = 'closed';
    issues.get(2)!.state = 'closed';
    await workflow();
    expect(pings[2]).toEqual(ok);
  });

  it('a settled report reports ok', async () => {
    file(1, report);
    agentsSay(found(-2));
    await workflow();
    expect(pings).toEqual([ok]);
  });

  it.each([
    ['is down', () => { spookyDown = true; }],
    ['has no link set', () => { vi.stubEnv('SPOOKY_PING_REPORTS', ''); }],
  ])('when Spooky %s, reports are handled the same and the link is not logged', async (_, broken) => {
    broken();
    file(1, { ...report, issue: 'other' });
    file(2, report);
    agentsSay(found(-2));
    await expect(workflow()).resolves.toEqual([1, 2]);
    expectForPerson(1, 'something other than one position');
    expectClosed(2, 'The recheck agrees');
    expect(pings).toEqual([]);
    expect(vi.mocked(console.log).mock.calls.join('\n')).not.toContain('spooky.invalid');
  });

  it('no comment we write can mention anyone', async () => {
    file(1, report);
    await needsPerson(1, '@someone and @org/team said so');
    file(2, { ...report, candidate: '@someone' });
    file(3, { ...report, sourceUrl: 'https://example.org/@someone' });
    agentsSay({ abortion: { ...found(2).abortion, quote: 'a quote by @someone about abortion', sourceUrl: 'https://example.org/@someone' } });
    await workflow();
    const written = [...issues.values()].flatMap((i) => i.comments);
    expect(written.length).toBeGreaterThanOrEqual(3);
    for (const c of written) expect(c).not.toContain('@');
  });
});

// The line of reader reports, kept in GitHub itself: every open "claim-report" issue that is not
// marked "needs-person" is waiting. A canceled or crashed run loses nothing, because the next run
// reads the line again. No npm packages here, so it still works when an install fails.
//
//   node scripts/recheck-queue.ts queue   # prints the waiting issue numbers
//   node scripts/recheck-queue.ts sweep   # flags any of $LISTED that a run did not finish
//   node scripts/recheck-queue.ts alert   # tells Spooky how many reports wait for a person

import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = process.env.GITHUB_REPOSITORY || 'n8peace/open-election-data';
export const REPORT = 'claim-report';
export const NEEDS_PERSON = 'needs-person';
export const RUNNING = 'rechecking';
export const DONE = 'rechecked';
const DID_NOT_FINISH = 'The automatic recheck did not finish.';

export interface Issue { number: number; title: string; body: string | null; state: string; labels: { name: string }[]; pull_request?: unknown }

export async function github(method: string, url: string, body?: unknown, ignore: number[] = []): Promise<unknown> {
  const res = await fetch(`${process.env.GITHUB_API_URL || 'https://api.github.com'}/repos/${REPO}${url}`, {
    method,
    headers: { accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok && !ignore.includes(res.status)) throw new Error(`GitHub ${method} ${url} returned ${res.status}`);
  return res.ok && res.status !== 204 ? res.json() : null;
}

export const getIssue = (n: number) => github('GET', `/issues/${n}`) as Promise<Issue>;
export const has = (i: Issue, label: string) => i.labels.some((l) => l.name === label);

const addLabel = async (n: number, name: string, color: string) => {
  await github('POST', '/labels', { name, color }, [422]); // 422: it already exists
  await github('POST', `/issues/${n}/labels`, { labels: [name] });
};
const dropLabel = (n: number, name: string) => github('DELETE', `/issues/${n}/labels/${name}`, undefined, [404]);
// Nothing we write may ping anyone on GitHub.
const comment = (n: number, body: string) => github('POST', `/issues/${n}/comments`, { body: body.replace(/@/g, '(at)') });

export const markRunning = (n: number) => addLabel(n, RUNNING, 'C5DEF5');

/** Leaves the issue open and marked, and says why. The alert is sent by alert(). */
export async function needsPerson(n: number, why: string): Promise<void> {
  await comment(n, `${why}\n\nThis report needs a person. It stays open.`);
  await addLabel(n, NEEDS_PERSON, 'B60205');
  await dropLabel(n, RUNNING);
}

/** The recheck settled it: comment, mark, and close. */
export async function closeReport(n: number, body: string): Promise<void> {
  await comment(n, body);
  await addLabel(n, DONE, '5319E7');
  await dropLabel(n, RUNNING);
  await github('PATCH', `/issues/${n}`, { state: 'closed', state_reason: 'completed' });
}

const waiting = (i: Issue) => i.state === 'open' && has(i, REPORT) && !has(i, NEEDS_PERSON) && !has(i, DONE);

async function openIssues(): Promise<Issue[]> {
  const out: Issue[] = [];
  for (let page = 1; ; page++) {
    const batch = (await github('GET', `/issues?state=open&sort=created&direction=asc&per_page=100&page=${page}`)) as Issue[];
    out.push(...batch.filter((i) => !i.pull_request));
    if (batch.length < 100) return out;
  }
}

/** The reports to recheck now, oldest first. Only one run works the line at a time. */
export async function queue(): Promise<number[]> {
  const out: number[] = [];
  for (const i of await openIssues()) {
    if (waiting(i)) {
      // Still marked as running means an earlier run died on it. Don't pay to try again.
      if (has(i, RUNNING)) await needsPerson(i.number, DID_NOT_FINISH);
      else out.push(i.number);
    } else if (!has(i, REPORT) && !has(i, NEEDS_PERSON) && !has(i, DONE) && i.title.startsWith('Report:') && i.body?.includes('```json plainballot-report')) {
      // Filed by hand from the site's pre-filled form. It never starts a paid recheck.
      await needsPerson(i.number, 'This report was filed without the recheck label, so no automatic recheck ran.');
    }
  }
  return out.slice(0, 200); // the rest wait for the next run
}

/** After a run: anything it listed and did not finish (crash, timeout, cancel) goes to a person. */
export async function sweep(listed: number[]): Promise<void> {
  for (const n of listed) {
    if (waiting(await getIssue(n))) await needsPerson(n, DID_NOT_FINISH);
  }
}

/**
 * Spooky's check reads "failed" while any report waits for a person, and recovers when none does.
 * Only the number is sent. A problem here is logged and dropped: reports are already marked, and a
 * check that stops hearing from us raises its own alarm. The link is a secret, so never log it.
 */
export async function alert(): Promise<void> {
  try {
    const n = (await openIssues()).filter((i) => has(i, NEEDS_PERSON)).length;
    const said = `Reports waiting for a person: ${n}`;
    console.log(said);
    const link = process.env.SPOOKY_PING_REPORTS;
    if (!link) return console.log('::warning::SPOOKY_PING_REPORTS is not set, so no alert was sent.');
    const res = await fetch(n ? `${link}?status=fail` : link, { ...(n ? { method: 'POST', body: said } : {}), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) console.log(`::warning::Spooky returned ${res.status}.`);
  } catch {
    console.log('::warning::The alert was not sent. The next run tries again.');
  }
}

async function main() {
  if (process.argv[2] === 'sweep') return sweep(JSON.parse(process.env.LISTED || '[]'));
  if (process.argv[2] === 'alert') return alert();
  const line = `issues=${JSON.stringify(await queue())}`;
  console.log(line);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, line + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}

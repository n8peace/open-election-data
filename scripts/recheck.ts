// Rechecks a claim a voter reported. See .github/workflows/recheck.yml.
//
//   npm run recheck -- 123             # by hand: writes recheck-summary.md and the research file only
//   npm run recheck -- 123 --publish   # the workflow: also pushes, comments, labels, and closes
//
// Reads the structured block the report form wrote, runs fresh independent agents
// on just that claim (3, escalating to 10 on disagreement), and updates the
// research file. A position the agents can't confirm is put on hold, never deleted,
// and anything they can't settle stays open for a person.
// The voter's free-text words are never given to the agents; only their link.

import { execFile } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { clearHold, contestKey, nameKey, PositionsFileSchema, type HoldReason, type PositionsFileInput } from '../lib/ballot/positions';
import { ISSUE_IDS, issueById, NEITHER, type IssueId } from '../lib/issues';
import { researchWithConsensus } from '../lib/research/run';
import { closeReport, DONE, getIssue, github, has, markRunning, needsPerson, NEEDS_PERSON, REPORT } from './recheck-queue';

interface ReportBlock { contestId: string; office: string; district?: string; candidate?: string; issue: string; sourceUrl?: string }

interface Outcome {
  /** The comment on the issue. */
  text: string;
  needsPerson: boolean;
  /** Set when the research file changed: the commit message. */
  commit?: string;
  file?: string;
}

const HELD_BECAUSE: Record<HoldReason, string> = {
  'source-changed': 'the quote is no longer on the source page',
  'agents-disagreed': 'an earlier recheck did not agree',
  'no-source-found': 'an earlier recheck found no source',
};

/** Words from a report or a web page must not ping anyone. */
const safe = (s: string) => s.replace(/@/g, '(at)');

export function readReport(body: string): ReportBlock {
  // The form writes its block last. The voter's words come first and are quoted.
  const blocks = [...body.matchAll(/^```json plainballot-report\r?\n(.*?)\r?\n```\r?$/gm)];
  if (!blocks.length) throw new Error('No report block in this issue.');
  return JSON.parse(blocks[blocks.length - 1][1]);
}

async function findFile(dir: string, r: ReportBlock): Promise<string | null> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json') && !f.startsWith('_'));
  for (const f of files) {
    const d = JSON.parse(await readFile(path.join(dir, f), 'utf8'));
    const key = contestKey(d.office, d.district);
    if (key === r.contestId || key === contestKey(r.office, r.district)) return f;
  }
  return null;
}

const person = (text: string): Outcome => ({ text, needsPerson: true });

/** Runs the recheck and writes the research file if the result calls for it. */
export async function assess(r: ReportBlock, root: string): Promise<Outcome> {
  if (r.issue === 'roster') return person('This report is about who is on the ballot. No automatic recheck runs for that.');
  if (r.issue === 'other') return person('This report is about something other than one position. No automatic recheck runs for that.');
  if (!r.candidate) return person('This report does not name a candidate, so no recheck ran.');
  const dir = path.join(root, 'data', 'positions');
  const file = await findFile(dir, r);
  if (!file) return person(`We have no research for **${safe(r.office)}** yet, so there is nothing to recheck.`);
  if (!(ISSUE_IDS as readonly string[]).includes(r.issue)) throw new Error(`Unknown issue "${r.issue}"`);
  const id = r.issue as IssueId;
  const i = issueById[id];

  const fullPath = path.join(dir, file);
  const raw = JSON.parse(await readFile(fullPath, 'utf8')) as PositionsFileInput;
  const choice = raw.choices.find((c) => nameKey(c.name) === nameKey(r.candidate!));
  if (!choice) return person(`We could not find ${safe(r.candidate)} in our research for **${safe(raw.office)}**, so no recheck ran.`);
  if (!raw.issues.includes(id)) return person(`We do not track ${i.name} for this race, so no recheck ran.`);

  const before = choice.stances?.[id];
  const beforeHeld = choice.held?.[id];
  const res = await researchWithConsensus({
    name: choice.name,
    office: [raw.office, raw.district].filter(Boolean).join(', '),
    issues: [id],
    seedUrls: r.sourceUrl ? [r.sourceUrl] : undefined,
  });
  const d = res.decisions[id];
  const describe = (s?: { toward: string; strength: string }) => (s ? `${s.strength} · ${s.toward}` : 'no sourced position');
  const lines = [
    `**Recheck of ${choice.name} on ${i.name}** (${res.runs} independent agents: ${res.models.join(', ')})`,
    '',
    `- Before: ${beforeHeld ? `on hold because ${HELD_BECAUSE[beforeHeld.reason]}` : describe(before)}`,
  ];
  const write = async (commit: string, text: string, forPerson: boolean): Promise<Outcome> => {
    PositionsFileSchema.parse(raw); // never write an invalid file
    raw.checkedAt = new Date().toISOString().slice(0, 10);
    await writeFile(fullPath, JSON.stringify(raw, null, 2) + '\n');
    return { text: [...lines, '', text].join('\n'), needsPerson: forPerson, commit, file: path.join('data', 'positions', file) };
  };
  const unchanged = (text: string, forPerson: boolean): Outcome => ({ text: [...lines, '', text].join('\n'), needsPerson: forPerson });
  const agreesText = 'The recheck agrees with what we had, so nothing changes. If you still think it is wrong, send a new report with a link that shows it.';

  if (d?.stance) {
    const s = d.stance;
    const next = { toward: s.pos === 0 ? NEITHER : s.pos < 0 ? i.l : i.r, strength: (Math.abs(s.pos) === 2 ? 'strong' : 'lean') as 'lean' | 'strong', text: s.text, quote: s.quote, sourceUrl: s.sourceUrl, agreement: d.agreement, ...(s.voice ? { voice: s.voice } : {}) };
    lines.push(`- After: ${describe(next)} (${d.agreement} agree). Source: ${safe(next.sourceUrl)}`, `  > ${safe(next.quote).replace(/\n/g, '\n  > ')}`);
    if (before && before.toward === next.toward && before.strength === next.strength) return unchanged(agreesText, false);
    choice.stances = { ...choice.stances, [id]: next };
    clearHold(choice, id);
    return write('correction from independent agents', 'The recheck changed this position.', false);
  }

  const reason: HoldReason = d ? 'no-source-found' : 'agents-disagreed';
  lines.push(d ? `- After: the agents found no source (${d.agreement} found one).` : '- After: the agents did not agree.');
  if (beforeHeld) return unchanged('This position was already on hold, and this recheck did not settle it, so the hold stays.', true);
  if (!before) return unchanged('We had no position on file, so it stays blank.', true);
  choice.held = { ...choice.held, [id]: { reason, sourceUrl: before.sourceUrl, position: before } };
  delete choice.stances[id];
  return write('position put under review', 'We put the position under review. It is kept on file, and only a person or a new confirmed source changes or removes it.', true);
}

const run = promisify(execFile);
async function push(root: string, file: string, message: string): Promise<void> {
  const git = (...args: string[]) => run('git', ['-c', 'user.name=plainballot-bot', '-c', 'user.email=plainballot-bot@users.noreply.github.com', ...args], { cwd: root });
  await git('add', '--', file);
  await git('commit', '-m', message);
  for (let attempt = 1; ; attempt++) {
    try {
      await git('push', 'origin', 'HEAD:main');
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      await git('pull', '--rebase', 'origin', 'main');
    }
  }
}

/** One report, start to finish. Anything that throws leaves the issue open for a person. */
export async function recheck(n: number, { root = process.cwd(), publish = false } = {}): Promise<void> {
  if (!publish) {
    const outcome = await assess(readReport((await getIssue(n)).body ?? ''), root);
    await writeFile(path.join(root, 'recheck-summary.md'), outcome.text + '\n');
    console.log(outcome.text);
    return;
  }
  try {
    const issue = await getIssue(n);
    // Someone may have settled or relabeled it while it waited.
    if (issue.state !== 'open' || !has(issue, REPORT) || has(issue, NEEDS_PERSON) || has(issue, DONE)) return;
    await markRunning(n);
    const outcome = await assess(readReport(issue.body ?? ''), root);
    let text = outcome.text;
    if (outcome.commit) {
      await push(root, outcome.file!, `Recheck #${n}: ${outcome.commit}`);
      text += '\n\nThe change is saved. It shows on the site after the next data update.';
      // A push made with the workflow's own token starts no other workflow, so ask for the update.
      try {
        await github('POST', '/actions/workflows/publish.yml/dispatches', { ref: 'main' });
      } catch (e) {
        console.error((e as Error).message);
        await needsPerson(n, `${text}\n\nThe data update did not start.`);
        return;
      }
    }
    await (outcome.needsPerson ? needsPerson(n, text) : closeReport(n, text));
  } catch (e) {
    await needsPerson(n, 'The automatic recheck did not finish.');
    throw e;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const n = Number(process.argv[2]);
  (n ? recheck(n, { publish: process.argv.includes('--publish') }) : Promise.reject(new Error('Usage: npm run recheck -- <issue number> [--publish]'))).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

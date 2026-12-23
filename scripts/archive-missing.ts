// Replace stale source URLs with Internet Archive snapshots that contain the exact quote.
// npm run archive:missing -- data/positions/example.json --dry-run --report report.json
// --include-unreachable also looks for a copy when the live page no longer loads.
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fetchSource, quoteIsInSource, type Source } from '../lib/ai/research';
import { POSITIONS_DIR, PositionsFileSchema, type PositionsFileInput } from '../lib/ballot/positions';
import {
  ARCHIVE_STOP_EXIT_CODE,
  ArchiveRunStoppedError,
  ArchiveSession,
  DEFAULT_ARCHIVE_DELAY_MS,
  reportEntryIsComplete,
  type ArchiveSearchResult,
} from '../lib/research/archive';

const ARCHIVE_PREFIX = 'https://web.archive.org/';
const DEFAULT_PROGRESS_FILE = 'archive-missing-progress.json';

interface Options {
  files: string[];
  dryRun: boolean;
  includeUnreachable: boolean;
  reportFile?: string;
  resumeFile?: string;
  onlyFile?: string;
  delayMs: number;
}

interface ReportEntry {
  file: string;
  choice: string;
  issue: string;
  sourceUrl: string;
  state: ArchiveSearchResult['state'];
  archivedUrl?: string;
  reason: string;
}

function options(args: string[]): Options {
  const out: Options = {
    files: [],
    dryRun: false,
    includeUnreachable: false,
    delayMs: DEFAULT_ARCHIVE_DELAY_MS,
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--include-unreachable') out.includeUnreachable = true;
    else if (arg === '--report') out.reportFile = requiredValue(args, ++index, arg);
    else if (arg === '--resume') out.resumeFile = requiredValue(args, ++index, arg);
    else if (arg === '--only') out.onlyFile = requiredValue(args, ++index, arg);
    else if (arg === '--delay' || arg === '--delay-ms') {
      const value = Number(requiredValue(args, ++index, arg));
      if (!Number.isFinite(value) || value < 0) throw new Error(`${arg} must be a nonnegative number of milliseconds`);
      out.delayMs = value;
    } else if (arg.startsWith('-')) throw new Error(`Unknown argument: ${arg}`);
    else out.files.push(arg);
  }
  return out;
}

function requiredValue(args: string[], index: number, option: string): string {
  const value = args[index];
  if (!value || value.startsWith('-')) throw new Error(`${option} requires a file or value`);
  return value;
}

function sourceCache() {
  const cache = new Map<string, Promise<Source | null>>();
  return (url: string): Promise<Source | null> => {
    let pending = cache.get(url);
    if (!pending) {
      pending = fetchSource(url).catch(() => null);
      cache.set(url, pending);
    }
    return pending;
  };
}

function resolveFile(arg: string): string {
  return path.isAbsolute(arg)
    ? arg
    : path.dirname(arg) === '.' ? path.join(POSITIONS_DIR, arg) : path.resolve(arg);
}

function reportKey(entry: Pick<ReportEntry, 'file' | 'choice' | 'issue'>): string {
  return `${entry.file}\n${entry.choice}\n${entry.issue}`;
}

function reportReason(result: ArchiveSearchResult): string {
  if (result.state === 'found') return 'Quote matched word for word in the loaded archived page.';
  if (result.state === 'no-copy') return 'Both capture lists loaded and every listed capture loaded without the quote.';
  return result.reason;
}

function reportEntry(file: string, choice: string, issue: string, sourceUrl: string, result: ArchiveSearchResult): ReportEntry {
  return {
    file,
    choice,
    issue,
    sourceUrl,
    state: result.state,
    ...(result.state === 'found' ? { archivedUrl: result.archivedUrl } : {}),
    reason: reportReason(result),
  };
}

function isReportEntry(value: unknown): value is ReportEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<ReportEntry>;
  return typeof entry.file === 'string'
    && typeof entry.choice === 'string'
    && typeof entry.issue === 'string'
    && typeof entry.sourceUrl === 'string'
    && (entry.state === 'found' || entry.state === 'no-copy' || entry.state === 'could-not-search')
    && typeof entry.reason === 'string'
    && (entry.state !== 'found' || typeof entry.archivedUrl === 'string');
}

async function readReport(file: string): Promise<ReportEntry[]> {
  const value: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(value) || !value.every(isReportEntry)) throw new Error(`${file} is not a valid archive report`);
  return value;
}

async function writeReport(file: string, entries: Map<string, ReportEntry>): Promise<void> {
  const dest = path.resolve(file);
  const temp = `${dest}.tmp`;
  await writeFile(temp, JSON.stringify([...entries.values()], null, 2) + '\n');
  await rename(temp, dest);
}

async function readOnly(file: string): Promise<Map<string, Set<string>>> {
  const selected = new Map<string, Set<string>>();
  for (const [lineNumber, sourceLine] of (await readFile(file, 'utf8')).split(/\r?\n/).entries()) {
    const line = sourceLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('|').map((part) => part.trim());
    if (parts.length !== 3 || parts.some((part) => !part)) {
      throw new Error(`${file}:${lineNumber + 1} must be "file | choice | issue"`);
    }
    const [listedFile, choice, issue] = parts;
    const name = path.basename(listedFile);
    const choices = selected.get(name) ?? new Set<string>();
    choices.add(`${choice}\n${issue}`);
    selected.set(name, choices);
  }
  return selected;
}

function logResult(file: string, choice: string, issue: string, result: ArchiveSearchResult): void {
  const prefix = `${file} | ${choice} | ${issue}`;
  if (result.state === 'found') console.log(`${prefix}: archived ${result.archivedUrl}`);
  else if (result.state === 'no-copy') console.log(`${prefix}: fully searched; no archived copy has the quote`);
  else console.log(`${prefix}: could not search: ${result.reason}`);
}

async function filesToCheck(opts: Options, selected?: Map<string, Set<string>>): Promise<string[]> {
  if (opts.files.length > 0) {
    return opts.files.map(resolveFile).filter((file) => !selected || selected.has(path.basename(file)));
  }
  if (selected) return [...selected.keys()].sort().map(resolveFile);
  return (await readdir(POSITIONS_DIR))
    .filter((file) => file.endsWith('.json') && !file.startsWith('_'))
    .sort()
    .map((file) => path.join(POSITIONS_DIR, file));
}

async function main(): Promise<number> {
  const opts = options(process.argv.slice(2));
  const selected = opts.onlyFile ? await readOnly(opts.onlyFile) : undefined;
  const files = await filesToCheck(opts, selected);
  const loadSource = sourceCache();
  const archive = new ArchiveSession({ delayMs: opts.delayMs });
  const priorEntries = opts.resumeFile ? await readReport(opts.resumeFile) : [];
  const entries = new Map(priorEntries.map((entry) => [reportKey(entry), entry]));
  const reportFile = opts.reportFile ?? opts.resumeFile;
  const counts = { stances: 0, alreadyArchived: 0, present: 0, unreachable: 0, missing: 0, archived: 0, noCopy: 0, couldNotSearch: 0, resumed: 0, filesChanged: 0 };

  try {
    for (const dest of files) {
      const file = path.basename(dest);
      const raw = JSON.parse(await readFile(dest, 'utf8')) as PositionsFileInput;
      let changed = false;
      for (const choice of raw.choices) {
        for (const [issue, stance] of Object.entries(choice.stances)) {
          if (!stance || (selected && !selected.get(file)?.has(`${choice.name}\n${issue}`))) continue;
          counts.stances++;
          const key = reportKey({ file, choice: choice.name, issue });
          const previous = entries.get(key);
          if (previous && previous.sourceUrl === stance.sourceUrl && reportEntryIsComplete(previous)) {
            counts.resumed++;
            if (previous.state === 'found' && previous.archivedUrl && !opts.dryRun) {
              stance.sourceUrl = previous.archivedUrl;
              changed = true;
            }
            continue;
          }
          if (stance.sourceUrl.startsWith(ARCHIVE_PREFIX)) {
            counts.alreadyArchived++;
            continue;
          }
          const page = await loadSource(stance.sourceUrl);
          if (!page) {
            counts.unreachable++;
            console.log(`${file} | ${choice.name} | ${issue}: unreachable`);
            if (!opts.includeUnreachable) continue;
          } else if (quoteIsInSource(stance.quote, stance.sourceUrl, [page])) {
            counts.present++;
            continue;
          }

          counts.missing++;
          const result = await archive.search({ sourceUrl: stance.sourceUrl, quote: stance.quote, checkedAt: raw.checkedAt });
          logResult(file, choice.name, issue, result);
          entries.set(key, reportEntry(file, choice.name, issue, stance.sourceUrl, result));
          if (reportFile) await writeReport(reportFile, entries);

          if (result.state === 'found') {
            counts.archived++;
            if (!opts.dryRun) {
              stance.sourceUrl = result.archivedUrl;
              changed = true;
            }
          } else if (result.state === 'no-copy') counts.noCopy++;
          else counts.couldNotSearch++;
        }
      }
      if (changed) {
        PositionsFileSchema.parse(raw);
        const temp = `${dest}.archive.tmp`;
        await writeFile(temp, JSON.stringify(raw, null, 2) + '\n');
        await rename(temp, dest);
        counts.filesChanged++;
      }
    }
  } catch (error) {
    if (!(error instanceof ArchiveRunStoppedError)) throw error;
    const progressFile = reportFile ?? path.resolve(DEFAULT_PROGRESS_FILE);
    await writeReport(progressFile, entries);
    console.error(`${error.message} Progress saved to ${progressFile}.`);
    return ARCHIVE_STOP_EXIT_CODE;
  }

  if (reportFile) await writeReport(reportFile, entries);
  console.log(`${opts.dryRun ? 'Dry run: ' : ''}${counts.stances} stances checked; ${counts.present} current; ${counts.alreadyArchived} already archived; ${counts.unreachable} unreachable; ${counts.missing} missing; ${counts.archived} archived; ${counts.noCopy} fully searched without a copy; ${counts.couldNotSearch} could not be searched; ${counts.resumed} skipped from resume; ${counts.filesChanged} files changed.`);
  return 0;
}

main()
  .then((exitCode) => { process.exitCode = exitCode; })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });

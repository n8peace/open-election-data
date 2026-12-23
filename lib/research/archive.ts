import { execFile } from 'node:child_process';
import { htmlToText, quoteIsInSource, type Source } from '../ai/research';

const DEFAULT_ARCHIVE_TIMESTAMP = '20261103';
export const DEFAULT_ARCHIVE_DELAY_MS = 5_000;
export const DEFAULT_CAPTURE_LIMIT = 5;
export const ARCHIVE_STOP_EXIT_CODE = 75;
const MAX_PAGE_CHARS = 20_000; // the same cut the nightly check makes, so a link we accept passes there too
const USER_AGENT = 'PlainBallotResearch/0.1 (+https://plainballot.com/methodology)';

export interface CdxCapture {
  timestamp: string;
  originalUrl: string;
}

export type ArchiveSearchResult =
  | { state: 'found'; archivedUrl: string }
  | { state: 'no-copy' }
  | { state: 'could-not-search'; reason: string };

export interface ArchiveReportState {
  state: ArchiveSearchResult['state'];
  reason?: string;
}

export class ArchiveRunStoppedError extends Error {
  readonly exitCode = ARCHIVE_STOP_EXIT_CODE;

  constructor(message: string) {
    super(message);
    this.name = 'ArchiveRunStoppedError';
  }
}

class ArchiveRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveRequestError';
  }
}

export interface ArchiveSessionOptions {
  fetchImpl?: typeof fetch;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  captureLimit?: number;
  requestTimeoutMs?: number;
}

export interface ArchiveQuote {
  sourceUrl: string;
  quote: string;
  checkedAt?: string;
}

/** Converts a stance verification date to the compact timestamp Wayback expects. */
export function checkedAtTimestamp(checkedAt?: string): string {
  if (/^\d{8}$/.test(checkedAt ?? '')) return checkedAt!;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(checkedAt ?? '');
  return match ? `${match[1]}${match[2]}${match[3]}` : DEFAULT_ARCHIVE_TIMESTAMP;
}

export function archiveUrl(timestamp: string, originalUrl: string): string {
  return `https://web.archive.org/web/${timestamp}/${originalUrl}`;
}

export function reportEntryIsComplete(entry: ArchiveReportState): boolean {
  return entry.state === 'found' || entry.state === 'no-copy';
}

/** Reads the header-based JSON returned by CDX and returns valid captures newest first. */
export function capturesFromCdx(rows: unknown): CdxCapture[] {
  if (!Array.isArray(rows) || !Array.isArray(rows[0])) return [];
  const header = rows[0];
  const timestampIndex = header.indexOf('timestamp');
  const originalIndex = header.indexOf('original');
  const statusIndex = header.indexOf('statuscode');
  if (timestampIndex < 0 || originalIndex < 0) return [];

  const captures: CdxCapture[] = [];
  const seen = new Set<string>();
  for (const value of rows.slice(1)) {
    if (!Array.isArray(value)) continue;
    const timestamp = value[timestampIndex];
    const originalUrl = value[originalIndex];
    if (typeof timestamp !== 'string' || !/^\d{8,14}$/.test(timestamp)) continue;
    if (typeof originalUrl !== 'string' || !/^https?:\/\//.test(originalUrl)) continue;
    if (statusIndex >= 0 && String(value[statusIndex]) !== '200') continue;
    const key = `${timestamp}\n${originalUrl}`;
    if (seen.has(key)) continue;
    seen.add(key);
    captures.push({ timestamp, originalUrl });
  }
  return captures.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

function cdxResponseIsValid(rows: unknown): rows is unknown[][] {
  if (!Array.isArray(rows)) return false;
  if (rows.length === 0) return true;
  if (!Array.isArray(rows[0])) return false;
  return rows[0].includes('timestamp') && rows[0].includes('original');
}

function nextDate(timestamp: string): string {
  const year = Number(timestamp.slice(0, 4));
  const month = Number(timestamp.slice(4, 6));
  const day = Number(timestamp.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day + 1));
  return [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()]
    .map((part, index) => index === 0 ? String(part) : String(part).padStart(2, '0'))
    .join('');
}

function errorReason(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function refusalCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const code = 'code' in current && typeof current.code === 'string' ? current.code : undefined;
    if (code) return code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

function isConnectionRefusal(error: unknown): boolean {
  const code = refusalCode(error);
  if (code) return ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET'].includes(code);
  return error instanceof TypeError && /fetch failed|connection refused/i.test(error.message);
}

async function pdfToText(body: ArrayBuffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('pdftotext', ['-', '-'], { maxBuffer: 50 * 1024 * 1024, timeout: 30_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin?.end(Buffer.from(body));
  });
}

export class ArchiveSession {
  private readonly fetchImpl: typeof fetch;
  private readonly delayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly captureLimit: number;
  private readonly requestTimeoutMs: number;
  private lastRequestAt = 0;
  private consecutiveRefusals = 0;

  constructor(options: ArchiveSessionOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.delayMs = options.delayMs ?? DEFAULT_ARCHIVE_DELAY_MS;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.captureLimit = options.captureLimit ?? DEFAULT_CAPTURE_LIMIT;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
    if (!Number.isFinite(this.delayMs) || this.delayMs < 0) throw new Error('Archive delay must be a nonnegative number');
    if (!Number.isInteger(this.captureLimit) || this.captureLimit < 1) throw new Error('Archive capture limit must be a positive integer');
  }

  private async throttle(): Promise<void> {
    const wait = this.delayMs - (Date.now() - this.lastRequestAt);
    if (wait > 0) await this.sleep(wait);
    this.lastRequestAt = Date.now();
  }

  private async request(url: string): Promise<Response> {
    for (;;) {
      await this.throttle();
      try {
        const response = await this.fetchImpl(url, {
          headers: { 'user-agent': USER_AGENT },
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
        if (response.status === 429 || response.status === 503) {
          await this.recordRefusal(`${url} returned ${response.status}`);
          continue;
        }
        this.consecutiveRefusals = 0;
        if (!response.ok) throw new ArchiveRequestError(`${url} returned ${response.status}`);
        return response;
      } catch (error) {
        if (error instanceof ArchiveRunStoppedError || error instanceof ArchiveRequestError) throw error;
        if (isConnectionRefusal(error)) {
          await this.recordRefusal(`${url}: ${errorReason(error)}`);
          continue;
        }
        this.consecutiveRefusals = 0;
        throw new ArchiveRequestError(`${url}: ${errorReason(error)}`);
      }
    }
  }

  private async recordRefusal(reason: string): Promise<void> {
    this.consecutiveRefusals++;
    if (this.consecutiveRefusals >= 5) {
      throw new ArchiveRunStoppedError(`Stopped after 5 consecutive archive refusals. Last refusal: ${reason}`);
    }
    await this.sleep(this.delayMs * Math.min(2 ** this.consecutiveRefusals, 8));
  }

  private cdxUrl(sourceUrl: string, checkedAt: string, period: 'before' | 'after'): string {
    const params = new URLSearchParams({
      url: sourceUrl,
      output: 'json',
      filter: 'statuscode:200',
      collapse: 'digest',
      limit: String(-(this.captureLimit + 1)),
    });
    if (period === 'before') params.set('to', `${checkedAt}235959`);
    else params.set('from', `${nextDate(checkedAt)}000000`);
    return `https://web.archive.org/cdx/search/cdx?${params}`;
  }

  private async captures(sourceUrl: string, checkedAt: string, period: 'before' | 'after'):
    Promise<{ captures: CdxCapture[]; capped: boolean }> {
    const url = this.cdxUrl(sourceUrl, checkedAt, period);
    let rows: unknown;
    try {
      rows = await (await this.request(url)).json();
    } catch (error) {
      if (error instanceof ArchiveRunStoppedError || error instanceof ArchiveRequestError) throw error;
      throw new ArchiveRequestError(`${url}: invalid JSON: ${errorReason(error)}`);
    }
    if (!cdxResponseIsValid(rows)) throw new ArchiveRequestError(`${url}: invalid CDX response`);
    const captures = capturesFromCdx(rows);
    return { captures: captures.slice(0, this.captureLimit), capped: captures.length > this.captureLimit };
  }

  private async source(url: string): Promise<Source> {
    const response = await this.request(url);
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('pdf') || /\.pdf($|\?)/i.test(url)) {
      return { url, text: (await pdfToText(await response.arrayBuffer())).replace(/[ \t]+/g, ' ').slice(0, 400_000) };
    }
    const body = await response.text();
    return { url, text: (contentType.includes('html') ? htmlToText(body) : body).slice(0, MAX_PAGE_CHARS) };
  }

  async search({ sourceUrl, quote, checkedAt }: ArchiveQuote): Promise<ArchiveSearchResult> {
    const timestamp = checkedAtTimestamp(checkedAt);
    const incomplete: string[] = [];
    const seen = new Set<string>();

    for (const period of ['before', 'after'] as const) {
      let result: { captures: CdxCapture[]; capped: boolean };
      try {
        result = await this.captures(sourceUrl, timestamp, period);
      } catch (error) {
        if (error instanceof ArchiveRunStoppedError) throw error;
        incomplete.push(`${period} checkedAt capture list failed: ${errorReason(error)}`);
        continue;
      }
      if (result.capped) incomplete.push(`${period} checkedAt capture cap of ${this.captureLimit} was hit`);
      for (const capture of result.captures) {
        const candidate = archiveUrl(capture.timestamp, capture.originalUrl);
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        try {
          const source = await this.source(candidate);
          if (quoteIsInSource(quote, candidate, [source])) return { state: 'found', archivedUrl: candidate };
          if (source.text.length >= MAX_PAGE_CHARS) incomplete.push(`${candidate} is longer than we read`);
        } catch (error) {
          if (error instanceof ArchiveRunStoppedError) throw error;
          incomplete.push(`${candidate} failed: ${errorReason(error)}`);
        }
      }
    }

    return incomplete.length > 0
      ? { state: 'could-not-search', reason: incomplete.join('; ') }
      : { state: 'no-copy' };
  }
}

export function searchArchivedQuote(quote: ArchiveQuote, options: ArchiveSessionOptions = {}): Promise<ArchiveSearchResult> {
  return new ArchiveSession(options).search(quote);
}

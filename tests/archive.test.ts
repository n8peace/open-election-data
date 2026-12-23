import { describe, expect, it, vi } from 'vitest';
import {
  ArchiveRunStoppedError,
  archiveUrl,
  capturesFromCdx,
  checkedAtTimestamp,
  reportEntryIsComplete,
  searchArchivedQuote,
} from '../lib/research/archive';

const cdx = (captures: Array<[string, string]> = []) => [
  ['timestamp', 'original', 'statuscode'],
  ...captures.map(([timestamp, original]) => [timestamp, original, '200']),
];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

const html = (body: string, status = 200) => new Response(body, {
  status,
  headers: { 'content-type': 'text/html' },
});

function refused() {
  return new TypeError('fetch failed', { cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }) });
}

function searchWith(fetchImpl: typeof fetch, quote = 'The exact quote has enough words.') {
  return searchArchivedQuote({
    sourceUrl: 'https://example.com/issues',
    quote,
    checkedAt: '2026-09-25',
  }, {
    fetchImpl,
    delayMs: 0,
    sleep: async () => {},
    captureLimit: 3,
  });
}

describe('archive helpers', () => {
  it('converts a checkedAt date to the Wayback timestamp format', () => {
    expect(checkedAtTimestamp('2026-09-25')).toBe('20260925');
    expect(checkedAtTimestamp('20260925')).toBe('20260925');
    expect(checkedAtTimestamp()).toBe('20261103');
    expect(checkedAtTimestamp('not a date')).toBe('20261103');
  });

  it('builds a Wayback snapshot URL from a timestamp and original URL', () => {
    expect(archiveUrl('20260925123456', 'https://example.com/issues?q=housing')).toBe(
      'https://web.archive.org/web/20260925123456/https://example.com/issues?q=housing',
    );
  });

  it('picks valid CDX captures newest first using the response header', () => {
    const rows = [
      ['urlkey', 'timestamp', 'original', 'mimetype', 'statuscode', 'digest', 'length'],
      ['com,example)/', '20260901000000', 'http://example.com/', 'text/html', '200', 'A', '100'],
      ['com,example)/', '20261001000000', 'https://example.com/', 'text/html', '200', 'B', '100'],
      ['com,example)/', 'bad', 'https://example.com/', 'text/html', '200', 'C', '100'],
    ];

    expect(capturesFromCdx(rows)).toEqual([
      { timestamp: '20261001000000', originalUrl: 'https://example.com/' },
      { timestamp: '20260901000000', originalUrl: 'http://example.com/' },
    ]);
  });

  it('backs off after a refusal and succeeds on the retry', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(refused())
      .mockResolvedValueOnce(json(cdx([['20260924010203', 'https://example.com/issues']])))
      .mockResolvedValueOnce(html('<p>The exact quote has enough words.</p>'));

    await expect(searchWith(fetchImpl)).resolves.toEqual({
      state: 'found',
      archivedUrl: 'https://web.archive.org/web/20260924010203/https://example.com/issues',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('stops cleanly after five refusals in a row', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(refused());

    await expect(searchWith(fetchImpl)).rejects.toBeInstanceOf(ArchiveRunStoppedError);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it('reports no copy only after both capture lists load empty', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([]));

    await expect(searchWith(fetchImpl)).resolves.toEqual({ state: 'no-copy' });
  });

  it('reports no copy after every listed capture loads without the quote', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(cdx([['20260924000000', 'https://example.com/issues']])))
      .mockResolvedValueOnce(html('<p>Different words appear on this older page.</p>'))
      .mockResolvedValueOnce(json(cdx([['20261001000000', 'https://example.com/issues']])))
      .mockResolvedValueOnce(html('<p>Still no matching quotation on this page.</p>'));

    await expect(searchWith(fetchImpl)).resolves.toEqual({ state: 'no-copy' });
  });

  it('reports a failed capture request as could not search', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(cdx([['20260924000000', 'https://example.com/issues']])))
      .mockResolvedValueOnce(html('archive failure', 500))
      .mockResolvedValueOnce(json(cdx()));

    await expect(searchWith(fetchImpl)).resolves.toMatchObject({
      state: 'could-not-search',
      reason: expect.stringContaining('returned 500'),
    });
  });

  it('never says no copy when a page was longer than we read', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(cdx([['20260924000000', 'https://example.com/issues']])))
      .mockResolvedValueOnce(html(`<p>${'filler words '.repeat(3_000)}</p>`))
      .mockResolvedValueOnce(json(cdx()));

    await expect(searchWith(fetchImpl)).resolves.toMatchObject({
      state: 'could-not-search',
      reason: expect.stringContaining('longer than we read'),
    });
  });

  it('reports a hit capture cap as could not search fully', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(cdx([
        ['20260924000004', 'https://example.com/issues'],
        ['20260924000003', 'https://example.com/issues'],
        ['20260924000002', 'https://example.com/issues'],
        ['20260924000001', 'https://example.com/issues'],
      ])))
      .mockResolvedValueOnce(html('No matching quotation on capture one.'))
      .mockResolvedValueOnce(html('No matching quotation on capture two.'))
      .mockResolvedValueOnce(html('No matching quotation on capture three.'))
      .mockResolvedValueOnce(json(cdx()));

    await expect(searchWith(fetchImpl)).resolves.toMatchObject({
      state: 'could-not-search',
      reason: expect.stringContaining('capture cap of 3 was hit'),
    });
  });

  it('searches captures at or before checkedAt first and links a matched page', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(cdx([['20260925120000', 'https://example.com/issues']])))
      .mockResolvedValueOnce(html('<p>The exact quote has enough words.</p>'));

    const result = await searchWith(fetchImpl);

    expect(result.state).toBe('found');
    expect(String(fetchImpl.mock.calls[0][0])).toContain('to=20260925235959');
    expect(String(fetchImpl.mock.calls[0][0])).toContain('limit=-4');
  });

  it('treats found and fully searched report entries as complete on resume', () => {
    expect(reportEntryIsComplete({ state: 'found' })).toBe(true);
    expect(reportEntryIsComplete({ state: 'no-copy' })).toBe(true);
    expect(reportEntryIsComplete({ state: 'could-not-search', reason: 'timed out' })).toBe(false);
  });

  it('matches a stored quote containing a raw HTML entity', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(cdx([['20260924000000', 'https://example.com/issues']])))
      .mockResolvedValueOnce(html('<p>We’ll protect every voter in this election.</p>'));

    await expect(searchWith(fetchImpl, 'We&#8217;ll protect every voter in this election.')).resolves.toMatchObject({ state: 'found' });
  });

  it('does not match a quote with a one-word difference', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(cdx([['20260924000000', 'https://example.com/issues']])))
      .mockResolvedValueOnce(html('<p>We’ll protect every voter in this election.</p>'))
      .mockResolvedValueOnce(json(cdx()));

    await expect(searchWith(fetchImpl, "We'll protect every ballot in this election.")).resolves.toEqual({ state: 'no-copy' });
  });
});

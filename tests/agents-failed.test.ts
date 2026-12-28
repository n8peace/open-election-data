import { beforeEach, describe, expect, it, vi } from 'vitest';

const runAgent = vi.fn();
vi.mock('../lib/research/agent', () => ({ runAgent: (o: unknown) => runAgent(o), modelFor: () => 'test-model' }));
import { ISSUE_IDS } from '../lib/issues';
import { researchWithConsensus } from '../lib/research/run';

const opts = { name: 'Test Person', office: 'Mayor', issues: [ISSUE_IDS[0]] };
const quiet = () => {};

describe('agents that fail are not agents that found nothing', () => {
  beforeEach(() => { runAgent.mockReset(); });
  it('stops when every agent fails', async () => {
    runAgent.mockRejectedValue(new Error('down'));
    await expect(researchWithConsensus(opts, quiet)).rejects.toThrow('0 of 3 agents finished');
  });
  it('stops when only some of the first round finishes, even after the retry', async () => {
    runAgent.mockRejectedValue(new Error('down')).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    await expect(researchWithConsensus(opts, quiet)).rejects.toThrow('2 of 3 agents finished');
  });
  it('still reports no position when all three finish and find nothing', async () => {
    runAgent.mockResolvedValue({});
    const r = await researchWithConsensus(opts, quiet);
    expect(r.runs).toBe(3);
    expect(r.decisions[ISSUE_IDS[0]]?.stance ?? null).toBeNull();
  });
});

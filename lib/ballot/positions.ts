import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ISSUE_IDS, NEITHER, issueById, toPosition, type IssueId, type Position } from '../issues';
import { SideChoiceSchema } from '../side-choice';

// Researched positions live as reviewable JSON files in data/positions/, written by
// `npm run research`. They publish once independent agents agree and every quote
// verifies; `reviewed: true` marks files a person has also checked.

// In the files, a stance names its side in words (the dial's short label), so a
// person writing or reviewing research can't put someone on the wrong end by
// flipping a sign. It's converted to a number when loaded.
const StanceSchema = SideChoiceSchema.extend({
  text: z.string().min(10).max(240),
  quote: z.string().min(12),
  sourceUrl: z.url(),
  voice: z.enum(['own', 'record', 'reported']).optional(),
  /** How many independent research agents agreed, e.g. "3/3" or "7/10". */
  agreement: z.string().regex(/^\d+\/\d+$/).optional(),
});

const StancesSchema = z.partialRecord(z.enum(ISSUE_IDS), StanceSchema).transform((rec, ctx) => {
  const out: Partial<Record<IssueId, { pos: Position; text: string; quote: string; sourceUrl: string; voice?: 'own' | 'record' | 'reported'; agreement?: string }>> = {};
  for (const [id, s] of Object.entries(rec) as [IssueId, z.infer<typeof StanceSchema>][]) {
    if (!s) continue;
    const pos = toPosition(id, s.toward, s.strength);
    if (pos === null) {
      const i = issueById[id];
      ctx.addIssue({ code: 'custom', path: [id, 'toward'], message: `"${s.toward}" isn't a side of ${i.name}. Use "${i.l}", "${i.r}" or "${NEITHER}".` });
      continue;
    }
    out[id] = { pos, text: s.text, quote: s.quote, sourceUrl: s.sourceUrl, voice: s.voice, agreement: s.agreement };
  }
  return out;
});

// A position that is not shown or scored while it is in doubt. "source-changed": its quote left its
// source page. "agents-disagreed" and "no-source-found": a recheck could not confirm it. `position`
// keeps what we had, so nothing is lost until a person or a new confirmed source settles it. The
// published API leaves `position` out (scripts/build-api.ts).
export const HOLD_REASONS = ['source-changed', 'agents-disagreed', 'no-source-found'] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];
const HeldSchema = z.strictObject({
  reason: z.enum(HOLD_REASONS),
  sourceUrl: z.url({ protocol: /^https?$/ }).regex(/^https?:\/\//),
  position: StanceSchema.optional(),
});

export const PositionsFileSchema = z.object({
  office: z.string(),
  district: z.string().optional(),
  /** Which voters see this contest, e.g. "ca/cd-10" or "ca/county-contra-costa". See lib/address/census.ts. */
  division: z.string().regex(/^[a-z]{2}\/[a-z0-9-]+$/, 'Use a division key like "ca/cd-10" or "ca/county-contra-costa"').optional(),
  kind: z.enum(['candidate', 'measure', 'retention']).default('candidate'),
  /** Measures: a plain one-sentence description of what it does. */
  summary: z.string().max(400).optional(),
  issues: z.array(z.enum(ISSUE_IDS)),
  choices: z.array(
    z.object({
      name: z.string(),
      party: z.string().optional(),
      stances: StancesSchema,
      held: z.partialRecord(z.enum(ISSUE_IDS), HeldSchema).optional(),
    }),
  ),
  sources: z.string().optional(),
  checkedAt: z.string(),
  reviewed: z.boolean(),
}).superRefine((file, ctx) => {
  for (const [choiceIndex, choice] of file.choices.entries()) {
    for (const id of Object.keys(choice.held ?? {}) as IssueId[]) {
      if (choice.stances[id]) {
        ctx.addIssue({ code: 'custom', path: ['choices', choiceIndex, 'held', id], message: `${choice.name}: ${id} cannot be both held and in stances.` });
      }
      if (!file.issues.includes(id)) {
        ctx.addIssue({ code: 'custom', path: ['choices', choiceIndex, 'held', id], message: `${choice.name}: held issue ${id} is not listed in this contest's issues.` });
      }
    }
  }
});

export type PositionsFile = z.output<typeof PositionsFileSchema>;
/** The on-disk shape (sides named in words). */
export type PositionsFileInput = z.input<typeof PositionsFileSchema>;

export const POSITIONS_DIR = path.join(process.cwd(), 'data', 'positions');

export const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const contestKey = (office: string, district?: string) => slug([office, district].filter(Boolean).join(' '));
export const nameKey = (name: string) => slug(name).split('-').filter((p) => p.length > 1).sort().join('-');

export function clearHold(choice: { held?: Partial<Record<IssueId, unknown>> }, id: IssueId): void {
  if (!choice.held) return;
  delete choice.held[id];
  if (!Object.keys(choice.held).length) delete choice.held;
}

/** The published copy of a contest: a hold says why and where, never what the position was. */
export function withoutHeldPositions(file: PositionsFileInput): PositionsFileInput {
  return {
    ...file,
    choices: file.choices.map((c) => (c.held ? { ...c, held: Object.fromEntries(Object.entries(c.held).map(([id, h]) => [id, { reason: h!.reason, sourceUrl: h!.sourceUrl }])) } : c)),
  };
}

/** Loads all research files keyed by file name. */
export async function loadPositions(dir = POSITIONS_DIR): Promise<Map<string, PositionsFileInput>> {
  const out = new Map<string, PositionsFileInput>();
  const errors: string[] = [];
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
  for (const f of files) {
    const fullPath = path.join(dir, f);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(fullPath, 'utf8'));
    } catch {
      errors.push(`${fullPath}: invalid JSON`);
      continue;
    }
    const parsed = PositionsFileSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(...parsed.error.issues.map((issue) => `${fullPath}: ${issue.path.join('.') || '<root>'}: ${issue.message}`));
      continue;
    }
    out.set(f.replace(/\.json$/, ''), raw as PositionsFileInput);
  }
  if (errors.length) throw new Error(`Invalid positions files:\n${errors.join('\n')}`);
  return out;
}

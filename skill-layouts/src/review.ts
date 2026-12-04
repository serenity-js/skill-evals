// The reviewer's verdicts on the recorded rounds' runs, in review/scores.json, and how they combine with the
// patterns'. The runs had random IDs, and the reviewer scored each one's diff without seeing which layout, or which
// agent, produced it; mapping.json held the mapping from IDs to runs.
import { join } from 'node:path';

import { type Check, CHECKLIST, type ChecklistItem, type Verdict } from './conventions.ts';
import { evalRoot, type Layout } from './layouts.ts';

/** The rules the decisions made so far give the reviewer, each with the run it was made on */
export const REVIEW_GUIDE = join(evalRoot, 'review-guide.md');

import { type Agent } from './agents/index.ts';

export { type Agent, AGENTS } from './agents/index.ts';

export interface RunKey {
    agent: Agent;
    layout: Layout;
    request: string;
    repeat: number;
}

export interface PlannedRun extends RunKey {
    id: string;
}

export type ReviewScores = Record<string, Partial<Record<ChecklistItem, string>>>;

/** A reviewer's verdict, or undefined for one not given yet; anything other than pass, fail or n/a is refused. */
export function asVerdict(value: string | undefined, item: string): Verdict | undefined {
    if (value === undefined || value === '') {
        return undefined;
    }
    if (value === 'pass' || value === 'fail' || value === 'n/a') {
        return value;
    }
    throw new Error(`the review of ${ item } says "${ value }", but a verdict is pass, fail or n/a`);
}

/**
 * The verdict on each item: the reviewer's, for every item they scored, and the patterns' for the rest, whether or not
 * the run's request exercises it. The reviewer sees what the patterns can't, such as a task named after the user
 * interface, or a pattern's false alarm.
 */
export function combineVerdicts(ast: Check[], review: Partial<Record<ChecklistItem, string>> | undefined): Array<{ item: ChecklistItem, verdict: Verdict }> {
    return ast.map(({ item, verdict }) => ({ item, verdict: asVerdict(review?.[item], item) ?? verdict }));
}

const REVIEWERS_ONLY = new Set<ChecklistItem>(CHECKLIST.filter(item => item.scoredBy === 'reviewer').map(item => item.id));

/**
 * How many of the patterns' items of a run the reviewer scored, and on how many of those they disagree with the
 * patterns. The reviewer's own items don't count: the patterns always leave them n/a, so there's nothing to disagree with.
 */
export function disagreements(ast: Check[], review: Partial<Record<ChecklistItem, string>> | undefined): { scored: number, disagreed: number } {
    const scored = ast.filter(({ item }) => ! REVIEWERS_ONLY.has(item)).flatMap(({ item, verdict }) => {
        const reviewed = asVerdict(review?.[item], item);
        return reviewed ? [ reviewed !== verdict ] : [];
    });
    return { scored: scored.length, disagreed: scored.filter(Boolean).length };
}

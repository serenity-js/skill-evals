import { describe, expect, it } from 'vitest';

import { type Check } from '../src/conventions.ts';
import { combineVerdicts, disagreements } from '../src/review.ts';

describe('combineVerdicts', () => {

    const ast = (verdicts: Partial<Record<Check['item'], Check['verdict']>>): Check[] =>
        Object.entries(verdicts).map(([ item, verdict ]) => ({ item: item as Check['item'], verdict: verdict!, evidence: [] }));

    it("takes the reviewer's verdict over the patterns', for every item the reviewer scored", () => {
        expect(combineVerdicts(ast({ 'actor-names': 'pass', 'answering': 'fail', 'checks': 'n/a' }), { 'actor-names': 'fail', 'answering': 'pass', 'checks': 'pass' }))
            .toEqual([ { item: 'actor-names', verdict: 'fail' }, { item: 'answering', verdict: 'pass' }, { item: 'checks', verdict: 'pass' } ]);
    });

    it("uses the patterns' verdicts until the run is reviewed", () => {
        expect(combineVerdicts(ast({ 'actor-names': 'pass', 'checks': 'n/a' }), undefined))
            .toEqual([ { item: 'actor-names', verdict: 'pass' }, { item: 'checks', verdict: 'n/a' } ]);
        expect(combineVerdicts(ast({ 'actor-names': 'pass' }), { 'actor-names': '' }))
            .toEqual([ { item: 'actor-names', verdict: 'pass' } ]);
    });

    it("keeps the verdicts on the items a run's request doesn't exercise, the reviewer's and the patterns'", () => {
        expect(combineVerdicts(ast({ 'actor-names': 'n/a', 'checks': 'pass', 'names-without-the': 'fail' }), { 'actor-names': 'fail', 'checks': 'fail' }))
            .toEqual([ { item: 'actor-names', verdict: 'fail' }, { item: 'checks', verdict: 'fail' }, { item: 'names-without-the', verdict: 'fail' } ]);
    });

    it("gives verdicts on the questions and tasks run 89a97301 added, though its request, 11, doesn't list question-names", () => {
        const combined = combineVerdicts(ast({ 'question-names': 'n/a', 'tasks-for-steps': 'n/a' }), { 'question-names': 'pass', 'tasks-for-steps': 'fail' });

        expect(combined).toEqual([ { item: 'question-names', verdict: 'pass' }, { item: 'tasks-for-steps', verdict: 'fail' } ]);
    });

    it('refuses a verdict that is not pass, fail or n/a', () => {
        expect(() => combineVerdicts(ast({ 'actor-names': 'pass' }), { 'actor-names': 'yes' })).toThrow(/pass, fail or n\/a/);
    });
});

describe('disagreements', () => {

    const ast = (verdicts: Partial<Record<Check['item'], Check['verdict']>>): Check[] =>
        Object.entries(verdicts).map(([ item, verdict ]) => ({ item: item as Check['item'], verdict: verdict!, evidence: [] }));

    it('counts the items the reviewer scored, and those where they and the patterns disagree', () => {
        expect(disagreements(ast({ 'actor-names': 'pass', 'answering': 'fail', 'checks': 'n/a', 'waiting': 'n/a' }), { 'actor-names': 'pass', 'answering': 'pass', 'checks': 'pass', 'waiting': '' }))
            .toEqual({ scored: 3, disagreed: 2 });
    });

    it("doesn't count the reviewer's own items, which the patterns always leave n/a, as disagreements", () => {
        expect(disagreements(ast({ 'actor-names': 'pass', 'no-console-log': 'n/a', 'structure': 'n/a' }), { 'actor-names': 'pass', 'no-console-log': 'pass', 'structure': 'fail' }))
            .toEqual({ scored: 1, disagreed: 0 });
    });

    it("counts the items the run's request doesn't exercise too", () => {
        expect(disagreements(ast({ 'actor-names': 'n/a', 'checks': 'pass' }), { 'actor-names': 'fail', 'checks': 'pass' }))
            .toEqual({ scored: 2, disagreed: 1 });
    });

    it('counts nothing for a run that has not been reviewed', () => {
        expect(disagreements(ast({ 'actor-names': 'pass' }), undefined)).toEqual({ scored: 0, disagreed: 0 });
    });
});

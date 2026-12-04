import { describe, expect, it } from 'vitest';

import type { Layout } from '../src/layouts.ts';
import type { Agent } from '../src/review.ts';
import { renderSummary, type RunResult, summarise } from '../src/summary.ts';

interface Profile {
    /** correct runs, out of `of` */
    correct: number;
    /** conventions items passed, out of 10 per run */
    conventions?: number;
    /** runs that loaded the right skills */
    loaded?: number;
    /** runs after the correct ones whose npm test failed to reach the scenarios' APIs */
    networkFailures?: number;
    /** runs after those whose agent errored or made no tool calls */
    agentFailures?: number;
    /** runs the agent didn't finish before the timeout */
    timeouts?: number;
    /** runs whose stream didn't say which model they used */
    modelUnreported?: number;
    /** the models the runs report, in turn, as with a pin of "auto" */
    models?: string[];
    of?: number;
}

/** `of` runs of a layout with an agent: the first `correct` are correct, each passes `conventions` of 10 items. */
function runs(layout: Layout, agent: Agent, { correct, conventions = 5, loaded, networkFailures = 0, agentFailures = 0, timeouts = 0, modelUnreported = 0, models, of = 24 }: Profile): RunResult[] {
    return Array.from({ length: of }, (_, index) => ({
        id: `${ layout }-${ agent }-${ index }`,
        agent,
        layout,
        request: `request-${ index % 8 }`,
        repeat: Math.floor(index / 8) + 1,
        outcome: index < correct ? 'correct' : (index < correct + networkFailures ? 'network-failure' : (index < correct + networkFailures + agentFailures ? 'agent-failure' : 'incorrect')),
        loadingRight: layout === 'none' ? undefined : index < (loaded ?? of),
        timedOut: index < timeouts,
        conventions: { passed: conventions, applicable: 10 },
        tokens: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100 },
        durationMs: 60_000,
        // as the agents report them: Kiro credits, without tokens; Copilot tokens, without credits; neither a cost
        costUsd: undefined,
        tokensReported: agent === 'copilot',
        credits: agent === 'kiro' ? 0.75 : undefined,
        modelUnreported: index < modelUnreported,
        models: index < modelUnreported ? [] : [ models?.[index % models.length] ?? 'claude-sonnet-5.5' ],
    }));
}

describe('summarise', () => {

    const summary = summarise([
        ...runs('b', 'kiro', { correct: 18, conventions: 6, loaded: 12 }),
        ...runs('none', 'kiro', { correct: 12 }),
    ]);

    it('reports the counts behind every share', () => {
        expect(summary.b?.kiro?.correct).toEqual({ count: 18, of: 24 });
        expect(summary.b?.kiro?.conventions).toEqual({ count: 144, of: 240 });
        expect(summary.b?.kiro?.loading).toEqual({ count: 12, of: 24 });
    });

    it("leaves runs whose npm test couldn't reach the scenarios' APIs out of the correctness rate, and counts them", () => {
        const withFailures = summarise(runs('b', 'kiro', { correct: 18, networkFailures: 4 }));

        expect(withFailures.b?.kiro?.correct).toEqual({ count: 18, of: 20 });
        expect(withFailures.b?.kiro?.networkFailures).toBe(4);
        expect(withFailures.b?.kiro?.conventions.of).toBe(240);
    });

    it('leaves runs whose agent errored or made no tool calls out of the correctness rate too, and counts them apart from the network failures', () => {
        const withFailures = summarise(runs('b', 'copilot', { correct: 12, networkFailures: 2, agentFailures: 4 }));

        expect(withFailures.b?.copilot).toMatchObject({ correct: { count: 12, of: 18 }, networkFailures: 2, agentFailures: 4 });
        // the network failures' code still counts, as before; an agent failure's doesn't, since the agent didn't do the work
        expect(withFailures.b?.copilot?.conventions.of).toBe(200);
        expect(withFailures.b?.copilot?.loading).toEqual({ count: 20, of: 20 });
        expect(withFailures.b?.copilot?.byModel['claude-sonnet-5.5']?.correct).toEqual({ count: 12, of: 18 });
        expect(renderSummary(withFailures)).toContain('| Agent failures |');
        expect(renderSummary(withFailures)).toMatch(/^\| b \| copilot \| 24 \| 12\/18 \(67%\) \| 2 \| 4 \|/m);
    });

    it('breaks the results down by the mix of models each run used, when it used more than one', () => {
        const mixed = summarise(runs('b', 'copilot', { correct: 12, models: [ 'claude-sonnet-5.5', 'claude-sonnet-5.5 + gpt-6' ] }).map((run, index) => index % 2 === 1 ? { ...run, models: [ 'claude-sonnet-5.5', 'gpt-6' ] } : run));

        expect(Object.keys(mixed.b!.copilot!.byModel)).toEqual([ 'claude-sonnet-5.5', 'claude-sonnet-5.5 + gpt-6' ]);
    });

    it("counts the runs the agent didn't finish before the timeout", () => {
        expect(summarise(runs('b', 'kiro', { correct: 18, timeouts: 3 })).b?.kiro?.timeouts).toBe(3);
    });

    it("counts the runs whose stream didn't say which model they used", () => {
        expect(summarise(runs('b', 'kiro', { correct: 18, modelUnreported: 2 })).b?.kiro?.modelUnreported).toBe(2);
    });

    it("shows n/a for what an agent doesn't report: Kiro's tokens, Copilot's credits, and either's cost", () => {
        const both = summarise([ ...runs('b', 'kiro', { correct: 18 }), ...runs('b', 'copilot', { correct: 18 }) ]);
        const rendered = renderSummary(both);

        expect(rendered).toContain('| Mean tokens | Mean time | Credits | Cost |');
        expect(rendered).toMatch(/^\| b \| kiro \|.*\| n\/a \| 60 s \| 18\.00 \| n\/a \|$/m);
        expect(rendered).toMatch(/^\| b \| copilot \|.*\| 1100 \| 60 s \| n\/a \| n\/a \|$/m);
    });

    it('breaks the results down by the model each run reports, as with a pin of "auto"', () => {
        const auto = summarise(runs('b', 'copilot', { correct: 12, models: [ 'claude-sonnet-5.5', 'gpt-6' ], modelUnreported: 2 }));

        expect(auto.b?.copilot?.byModel).toEqual({
            '': { runs: 2, correct: { count: 2, of: 2 } },
            'claude-sonnet-5.5': { runs: 11, correct: { count: 5, of: 11 } },
            'gpt-6': { runs: 11, correct: { count: 5, of: 11 } },
        });
        expect(renderSummary(auto)).toContain('| b | copilot | gpt-6 | 11 | 5/11 (45%) |');
        expect(renderSummary(auto)).toContain('| b | copilot | (not reported) | 2 | 2/2 (100%) |');
    });

    it('reports conventions for the correct runs on their own', () => {
        expect(summary.b?.kiro?.conventionsOfCorrect).toEqual({ count: 108, of: 180 });
    });

    it("doesn't report loading for the layout without skills", () => {
        expect(summary.none?.kiro?.loading).toBeUndefined();
    });

    it('reports the cost: the credits Kiro used, and no tokens or dollars, which it reports none of', () => {
        expect(summary.b?.kiro?.totalCredits).toBe(18);
        expect(summary.b?.kiro?.meanTokens).toBeUndefined();
        expect(summary.b?.kiro?.meanDurationMs).toBe(60_000);
        expect(summary.b?.kiro?.totalCostUsd).toBeUndefined();
    });

    it("reports the tokens of Copilot's runs, and no credits", () => {
        const copilot = summarise(runs('b', 'copilot', { correct: 18 }));

        expect(copilot.b?.copilot?.meanTokens).toBe(1100);
        expect(copilot.b?.copilot?.totalCredits).toBeUndefined();
    });

    it('renders the shares with their counts', () => {
        expect(renderSummary(summary)).toContain('| b | kiro | 24 | 18/24 (75%) | 0 | 0 | 0 | 0 | 144/240 (60%) | 108/180 (60%) | 12/24 (50%) |');
    });
});

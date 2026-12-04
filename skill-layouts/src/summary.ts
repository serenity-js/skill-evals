// The results of each layout with each agent: the statistics the evaluation's decision rule read, which the summary
// still reports. The decision rule is gone with the layouts evaluation.
import { type Layout, LAYOUTS } from './layouts.ts';
import type { Outcome } from './outcome.ts';
import type { Agent } from './review.ts';
import type { Tokens } from './streams.ts';

export interface RunResult {
    id: string;
    agent: Agent;
    layout: Layout;
    request: string;
    repeat: number;
    /**
     * `correct` when `tsc --noEmit` and `npm test` both passed; `network-failure` when npm test couldn't reach the
     * scenarios' APIs; `agent-failure` when the agent errored or made no tool calls
     */
    outcome: Outcome;
    /** Whether the run read the skills its request needs; `undefined` for the layout without skills */
    loadingRight: boolean | undefined;
    /** The agent didn't finish before the timeout, and was stopped */
    timedOut: boolean;
    conventions: { passed: number, applicable: number };
    tokens: Tokens;
    durationMs: number;
    /** `undefined` when the agent doesn't report a cost */
    costUsd: number | undefined;
    /** Whether the run's stream reports tokens */
    tokensReported: boolean;
    /** The credits the run used, as Kiro reports them; `undefined` for an agent that doesn't */
    credits: number | undefined;
    /** The run's stream didn't say which model it used */
    modelUnreported: boolean;
    /** Every model the run's stream reports, or none */
    models: string[];
}

export interface Share {
    count: number;
    of: number;
}

export interface Stats {
    runs: number;
    /** Of the runs that didn't fail to reach the scenarios' APIs, or fail because the agent did */
    correct: Share;
    networkFailures: number;
    /** Runs whose agent errored or made no tool calls */
    agentFailures: number;
    timeouts: number;
    /** Runs whose stream didn't say which model they used */
    modelUnreported: number;
    conventions: Share;
    conventionsOfCorrect: Share;
    loading: Share | undefined;
    /** `undefined` when none of the runs' streams report tokens, as with Kiro's */
    meanTokens: number | undefined;
    /** `undefined` when any of the runs has no credits, as with an agent that doesn't report them */
    totalCredits: number | undefined;
    meanDurationMs: number;
    /** `undefined` when any of the runs has no cost, as with an agent that doesn't report one */
    totalCostUsd: number | undefined;
    /** The runs by the models each reports, joined with " + " when a run used more than one, and '' for none, as with a pin of "auto" */
    byModel: Record<string, { runs: number, correct: Share }>;
}

export type Summary = Partial<Record<Layout, Partial<Record<Agent, Stats>>>>;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const mean = (values: number[]) => values.length > 0 ? sum(values) / values.length : 0;
const totalTokens = (tokens: Tokens) => tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;

function conventionsOf(results: RunResult[]): Share {
    return { count: sum(results.map(result => result.conventions.passed)), of: sum(results.map(result => result.conventions.applicable)) };
}

/** A run says something about its layout unless the APIs were down, or the agent didn't do the work. */
const isJudged = (result: RunResult) => result.outcome !== 'network-failure' && result.outcome !== 'agent-failure';

const mixOf = (result: RunResult) => [ ...result.models ].sort().join(' + ');

function statsOf(results: RunResult[]): Stats {
    // an agent that failed didn't do the work, so its code and the skills it loaded say nothing about the layout
    const worked = results.filter(result => result.outcome !== 'agent-failure');
    const loaded = worked.filter(result => result.loadingRight !== undefined);
    const scored = results.filter(isJudged);
    const correct = results.filter(result => result.outcome === 'correct');
    return {
        runs: results.length,
        correct: { count: correct.length, of: scored.length },
        networkFailures: results.filter(result => result.outcome === 'network-failure').length,
        agentFailures: results.filter(result => result.outcome === 'agent-failure').length,
        timeouts: results.filter(result => result.timedOut).length,
        modelUnreported: results.filter(result => result.modelUnreported).length,
        conventions: conventionsOf(worked),
        conventionsOfCorrect: conventionsOf(correct),
        loading: loaded.length > 0 ? { count: loaded.filter(result => result.loadingRight).length, of: loaded.length } : undefined,
        meanTokens: results.some(result => result.tokensReported) ? mean(results.filter(result => result.tokensReported).map(result => totalTokens(result.tokens))) : undefined,
        totalCredits: results.every(result => result.credits !== undefined) ? sum(results.map(result => result.credits!)) : undefined,
        meanDurationMs: mean(results.map(result => result.durationMs)),
        totalCostUsd: results.every(result => result.costUsd !== undefined) ? sum(results.map(result => result.costUsd!)) : undefined,
        byModel: Object.fromEntries([ ...new Set(results.map(mixOf)) ].sort().map(model => {
            const theirs = results.filter(result => mixOf(result) === model);
            const judged = theirs.filter(isJudged);
            return [ model, { runs: theirs.length, correct: { count: judged.filter(result => result.outcome === 'correct').length, of: judged.length } } ];
        })),
    };
}

export function summarise(results: RunResult[]): Summary {
    const summary: Summary = {};
    for (const layout of LAYOUTS) {
        for (const agent of [ ...new Set(results.map(result => result.agent)) ]) {
            const theirs = results.filter(result => result.layout === layout && result.agent === agent);
            if (theirs.length > 0) {
                (summary[layout] ??= {})[agent] = statsOf(theirs);
            }
        }
    }
    return summary;
}

/** A share in percentage points. */
const points = (share: Share | undefined) => share && share.of > 0 ? 100 * share.count / share.of : 0;
function share(value: Share | undefined): string {
    return value ? `${ value.count }/${ value.of } (${ Math.round(points(value)) }%)` : 'n/a';
}

export function renderSummary(summary: Summary): string {
    const rows = LAYOUTS.flatMap(layout => Object.entries(summary[layout] ?? {}).map(([ agent, stats ]) =>
        `| ${ layout } | ${ agent } | ${ stats.runs } | ${ share(stats.correct) } | ${ stats.networkFailures } | ${ stats.agentFailures } | ${ stats.timeouts } | ${ stats.modelUnreported } | ${ share(stats.conventions) } | ${ share(stats.conventionsOfCorrect) } | ${ share(stats.loading) } | ${ stats.meanTokens === undefined ? 'n/a' : Math.round(stats.meanTokens) } | ${ Math.round(stats.meanDurationMs / 1000) } s | ${ stats.totalCredits === undefined ? 'n/a' : stats.totalCredits.toFixed(2) } | ${ stats.totalCostUsd === undefined ? 'n/a' : `$${ stats.totalCostUsd.toFixed(2) }` } |`));

    return [
        '# Skill layouts: results',
        '',
        '| Layout | Agent | Runs | Correct | Network failures | Agent failures | Timeouts | Model unreported | Conventions | Conventions, correct runs | Loaded the right skills | Mean tokens | Mean time | Credits | Cost |',
        '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
        ...rows,
        '',
        '## Models',
        '',
        'The models each run reports. With a pin, every run reports the pinned model; with "auto", whichever the agent picked, and a run that used several is listed under the mix, joined with +.',
        '',
        '| Layout | Agent | Model | Runs | Correct |',
        '|---|---|---|---|---|',
        ...LAYOUTS.flatMap(layout => Object.entries(summary[layout] ?? {}).flatMap(([ agent, stats ]) =>
            Object.entries(stats.byModel).map(([ model, { runs, correct } ]) => `| ${ layout } | ${ agent } | ${ model || '(not reported)' } | ${ runs } | ${ share(correct) } |`))),
        '',
        'Runs whose `npm test` couldn\'t reach the scenarios\' APIs are left out of the correctness rate, and counted under network failures; so are runs whose agent errored or made no tool calls, counted under agent failures.',
        '',
    ].join('\n');
}

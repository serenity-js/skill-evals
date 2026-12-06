// The summary of one results directory, one condition: the statistics of each agent's runs, and how the reviewer's
// verdicts, if any, compare with the patterns'.
import { type Agent, AGENTS } from '../agents/index.ts';
import type { Reviews, RunRecord } from './schemas.ts';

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
    /** `undefined` where the packages shipped no skills, so there was nothing to load */
    loading: Share | undefined;
    /** `undefined` when none of the runs' streams report tokens, as with Kiro's */
    meanTokens: number | undefined;
    /** `undefined` when any of the runs has no credits, as with an agent that doesn't report them */
    totalCredits: number | undefined;
    meanDurationMs: number;
    /** `undefined` when any of the runs has no cost, as with an agent that doesn't report one */
    totalCostUsd: number | undefined;
    /** The runs by the models each reports, joined with " + " when a run used more than one, and '' for none */
    byModel: Record<string, { runs: number, correct: Share }>;
}

/** What the statistics read of a run: its record, with the reviewer's verdicts over the patterns' */
interface Scored {
    readonly record: RunRecord;
    readonly conventions: { passed: number, applicable: number };
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const mean = (values: number[]) => values.length > 0 ? sum(values) / values.length : 0;

/** A run says something about its condition unless the APIs were down, or the agent didn't do the work */
const isJudged = ({ record }: Scored) => record.outcome !== 'network-failure' && record.outcome !== 'agent-failure';

const mixOf = ({ record }: Scored) => [ ...record.trace.models ].sort().join(' + ');

function conventionsOf(runs: Scored[]): Share {
    return { count: sum(runs.map(run => run.conventions.passed)), of: sum(runs.map(run => run.conventions.applicable)) };
}

function statsOf(runs: Scored[]): Stats {
    // an agent that failed didn't do the work, so its code and the skills it loaded say nothing about the condition
    const worked = runs.filter(({ record }) => record.outcome !== 'agent-failure');
    const loaded = worked.filter(({ record }) => record.loading.verdict !== 'n/a');
    const scored = runs.filter(isJudged);
    const correct = runs.filter(({ record }) => record.outcome === 'correct');
    const withTokens = runs.flatMap(({ record }) => record.usage.tokens ? [ record.usage.tokens ] : []);
    const credits = runs.map(({ record }) => record.usage.credits);
    const costs = runs.map(({ record }) => record.usage.costUsd);
    return {
        runs: runs.length,
        correct: { count: correct.length, of: scored.length },
        networkFailures: runs.filter(({ record }) => record.outcome === 'network-failure').length,
        agentFailures: runs.filter(({ record }) => record.outcome === 'agent-failure').length,
        timeouts: runs.filter(({ record }) => record.timedOut).length,
        modelUnreported: runs.filter(({ record }) => record.trace.modelUnreported).length,
        conventions: conventionsOf(worked),
        conventionsOfCorrect: conventionsOf(correct),
        loading: loaded.length > 0 ? { count: loaded.filter(({ record }) => record.loading.verdict === 'pass').length, of: loaded.length } : undefined,
        meanTokens: withTokens.length > 0 ? mean(withTokens.map(tokens => tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output)) : undefined,
        totalCredits: credits.every(value => value !== null) ? sum(credits as number[]) : undefined,
        meanDurationMs: mean(runs.map(({ record }) => record.durationMs)),
        totalCostUsd: costs.every(value => value !== null) ? sum(costs as number[]) : undefined,
        byModel: Object.fromEntries([ ...new Set(runs.map(mixOf)) ].sort().map(model => {
            const theirs = runs.filter(run => mixOf(run) === model);
            const judged = theirs.filter(isJudged);
            return [ model, { runs: theirs.length, correct: { count: judged.filter(({ record }) => record.outcome === 'correct').length, of: judged.length } } ];
        })),
    };
}

const points = (share: Share | undefined) => share && share.of > 0 ? 100 * share.count / share.of : 0;
const shown = (value: Share | undefined) => value ? `${ value.count }/${ value.of } (${ Math.round(points(value)) }%)` : 'n/a';

/** The statistics of one condition's runs, by agent, with the reviewer's verdicts over the patterns' */
export class Summary {

    /**
     * The summary of `records`, the runs of one results directory. A rule's verdict is the reviewer's, where `reviews`
     * has one, and otherwise the record's.
     */
    static of(records: readonly RunRecord[], reviews: Reviews): Summary {
        const scored = records.map(record => {
            const review = reviews[record.id] ?? {};
            const verdicts = new Map(record.verdicts.map(({ rule, verdict }) => [ rule, verdict ]));
            for (const [ rule, { verdict } ] of Object.entries(review)) {
                verdicts.set(rule, verdict);
            }
            return { record, conventions: { passed: [ ...verdicts.values() ].filter(verdict => verdict === 'pass').length, applicable: [ ...verdicts.values() ].filter(verdict => verdict !== 'n/a').length } };
        });
        // the reviewer's verdicts on the rules the patterns scored, and how many of those differ from the patterns'
        const compared = records.flatMap(record => record.verdicts
            .filter(({ by, rule }) => by === 'patterns' && reviews[record.id]?.[rule] !== undefined)
            .map(({ rule, verdict }) => reviews[record.id][rule].verdict !== verdict));
        const byAgent = new Map(AGENTS.flatMap(agent => {
            const theirs = scored.filter(({ record }) => record.agent === agent);
            return theirs.length > 0 ? [ [ agent, statsOf(theirs) ] as const ] : [];
        }));
        const reviewed = records.filter(record => Object.keys(reviews[record.id] ?? {}).length > 0).length;
        return new Summary(records.length, reviewed, { scored: compared.length, disagreed: compared.filter(Boolean).length }, byAgent);
    }

    readonly runs: number;
    /** How many of the runs the reviewer gave at least one verdict on */
    readonly reviewed: number;
    /** How many of the patterns' verdicts the reviewer gave one on too, and on how many of those they disagree */
    readonly review: { readonly scored: number, readonly disagreed: number };
    readonly byAgent: ReadonlyMap<Agent, Stats>;

    private constructor(runs: number, reviewed: number, review: { scored: number, disagreed: number }, byAgent: ReadonlyMap<Agent, Stats>) {
        this.runs = runs;
        this.reviewed = reviewed;
        this.review = review;
        this.byAgent = byAgent;
    }

    toJSON(): object {
        return { runs: this.runs, reviewed: this.reviewed, review: this.review, byAgent: Object.fromEntries(this.byAgent) };
    }

    toMarkdown(): string {
        const agents = [ ...this.byAgent ];
        return [
            '# Results',
            '',
            '| Agent | Runs | Correct | Network failures | Agent failures | Timeouts | Model unreported | Conventions | Conventions, correct runs | Loaded the right skills | Mean tokens | Mean time | Credits | Cost |',
            '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
            ...agents.map(([ agent, stats ]) =>
                `| ${ agent } | ${ stats.runs } | ${ shown(stats.correct) } | ${ stats.networkFailures } | ${ stats.agentFailures } | ${ stats.timeouts } | ${ stats.modelUnreported } | ${ shown(stats.conventions) } | ${ shown(stats.conventionsOfCorrect) } | ${ shown(stats.loading) } | ${ stats.meanTokens === undefined ? 'n/a' : Math.round(stats.meanTokens) } | ${ Math.round(stats.meanDurationMs / 1000) } s | ${ stats.totalCredits === undefined ? 'n/a' : stats.totalCredits.toFixed(2) } | ${ stats.totalCostUsd === undefined ? 'n/a' : `$${ stats.totalCostUsd.toFixed(2) }` } |`),
            '',
            '## Models',
            '',
            'The models each run reports. With a pin, every run reports the pinned model; with "auto", whichever the agent picked, and a run that used several is listed under the mix, joined with +.',
            '',
            '| Agent | Model | Runs | Correct |',
            '|---|---|---|---|',
            ...agents.flatMap(([ agent, stats ]) => Object.entries(stats.byModel).map(([ model, { runs, correct } ]) => `| ${ agent } | ${ model || '(not reported)' } | ${ runs } | ${ shown(correct) } |`)),
            '',
            'Runs whose `npm test` couldn\'t reach the scenarios\' APIs are left out of the correctness rate, and counted under network failures; so are runs whose agent errored or made no tool calls, counted under agent failures.',
            '',
            `${ this.runs } runs; ${ this.reviewed } reviewed. The reviewer's verdict replaces the patterns' for every rule they scored. They disagreed with the patterns on ${ this.review.disagreed } of the ${ this.review.scored } verdicts they gave on the patterns' rules.`,
            '',
        ].join('\n');
    }
}

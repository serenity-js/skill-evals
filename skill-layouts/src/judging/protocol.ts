import type { Share } from './share.ts';
import type { VerdictName } from './verdict.ts';

export type CalibrationStatus = 'calibrated' | 'calibrated against false alarms only' | 'calibrated against misses only' | 'not calibrated' | 'too few held-out verdicts';

/**
 * What the protocol decides an item from: the judge's agreement with the held-out verdicts, the held-out fails it
 * caught, and the held-out passes it kept; and, when the item is a rule of a specs directory the judge scores, how many
 * of its examples of each verdict the judge got right.
 */
export interface ItemEvidence {
    heldOut: Share;
    heldOutFailsCaught: Share;
    heldOutPassesKept: Share;
    examples?: Record<VerdictName, Share>;
}

/** A share the judge has to reach, as a fraction, and in words, as the reports say it, such as `two thirds`. */
export interface Threshold {
    fraction: number;
    words: string;
}

/** One of the protocol's criteria: when it's met, it decides the item's status, and says why. */
interface Criterion {
    status: CalibrationStatus;
    isMet(evidence: ItemEvidence): boolean;
    why(evidence: ItemEvidence): string;
}

const plural = (count: number, noun: string) => `${ count } ${ noun }${ count === 1 ? '' : 's' }`;

/** Whether the item has examples of `verdict`, and the judge got every one of them right */
const allRight = (evidence: ItemEvidence, verdict: VerdictName) => {
    const share = evidence.examples?.[verdict];
    return share !== undefined && share.of > 0 && share.count === share.of;
};

/**
 * The calibration's protocol, decided before the judge scores anything, as the README's "Calibrating the judge" says:
 * how many sessions judge each run, and when an item counts as calibrated. Its decision is the first of its criteria
 * that an item meets, in order; the last, calibrated, is met by any item that gets that far. An item calibrated against
 * false alarms only is calibrated when the judge gets every one of its fail examples right, and one calibrated against
 * misses only, every one of its pass examples; an item without examples is never decided by them.
 */
export class CalibrationProtocol {

    readonly sessionsPerRun: number;
    /** The share of held-out verdicts the judge has to agree with, of at least `minHeldOut` */
    readonly agreement: number;
    readonly minHeldOut: number;
    /** With at least `minFails` of the reviewer's held-out fails, the judge has to fail at least `caught` of those runs too */
    readonly minFails: number;
    readonly caught: Threshold;
    /** With fewer than `minPasses` of the reviewer's held-out passes, the agreement can't show that the judge tells a pass */
    readonly minPasses: number;

    private readonly criteria: readonly Criterion[];

    constructor({ sessionsPerRun = 3, agreement = 0.85, minHeldOut = 10, minFails = 3, caught = { fraction: 2 / 3, words: 'two thirds' }, minPasses = 3 }: Partial<Pick<CalibrationProtocol, 'sessionsPerRun' | 'agreement' | 'minHeldOut' | 'minFails' | 'caught' | 'minPasses'>> = {}) {
        this.sessionsPerRun = sessionsPerRun;
        this.agreement = agreement;
        this.minHeldOut = minHeldOut;
        this.minFails = minFails;
        this.caught = caught;
        this.minPasses = minPasses;
        this.criteria = [
            {
                status: 'too few held-out verdicts',
                isMet: ({ heldOut }) => heldOut.of < minHeldOut,
                why: ({ heldOut }) => `${ plural(heldOut.of, 'held-out verdict') }, of the ${ minHeldOut } it needs`,
            },
            {
                status: 'not calibrated',
                isMet: ({ heldOut }) => ! heldOut.isAtLeast(agreement),
                why: ({ heldOut }) => `agrees with ${ heldOut } held-out verdicts, under ${ agreement * 100 }%`,
            },
            {
                status: 'calibrated',
                isMet: evidence => evidence.heldOutFailsCaught.of < minFails && allRight(evidence, 'fail'),
                why: ({ heldOut, heldOutFailsCaught, examples }) => `agrees with ${ heldOut } held-out verdicts; the reviewer failed it in ${ plural(heldOutFailsCaught.of, 'held-out verdict') }, fewer than ${ minFails }, and the judge gets every one of its ${ plural(examples!.fail.of, 'fail example') } right`,
            },
            {
                status: 'calibrated against false alarms only',
                isMet: ({ heldOutFailsCaught }) => heldOutFailsCaught.of < minFails,
                why: ({ heldOutFailsCaught }) => `the reviewer failed it in ${ plural(heldOutFailsCaught.of, 'held-out verdict') }, fewer than ${ minFails }, so the agreement can't show that the judge tells a failure`,
            },
            {
                status: 'not calibrated',
                isMet: ({ heldOutFailsCaught }) => ! heldOutFailsCaught.isAtLeast(caught.fraction),
                why: ({ heldOutFailsCaught }) => `fails ${ heldOutFailsCaught } of the held-out runs the reviewer failed, under ${ caught.words }`,
            },
            {
                status: 'calibrated',
                isMet: evidence => evidence.heldOutPassesKept.of < minPasses && allRight(evidence, 'pass'),
                why: ({ heldOut, heldOutPassesKept, examples }) => `agrees with ${ heldOut } held-out verdicts; the reviewer passed it in ${ plural(heldOutPassesKept.of, 'held-out verdict') }, fewer than ${ minPasses }, and the judge gets every one of its ${ plural(examples!.pass.of, 'pass example') } right`,
            },
            {
                status: 'calibrated against misses only',
                isMet: ({ heldOutPassesKept }) => heldOutPassesKept.of < minPasses,
                why: ({ heldOutPassesKept }) => `the reviewer passed it in ${ plural(heldOutPassesKept.of, 'held-out verdict') }, fewer than ${ minPasses }, so the agreement can't show that the judge tells a pass`,
            },
            {
                status: 'calibrated',
                isMet: () => true,
                why: ({ heldOut, heldOutFailsCaught }) => `agrees with ${ heldOut } held-out verdicts, and fails ${ heldOutFailsCaught } of the held-out runs the reviewer failed`,
            },
        ];
    }

    /** The item's status, and why, from the first criterion it meets */
    decide(evidence: ItemEvidence): { status: CalibrationStatus, why: string } {
        const met = this.criteria.find(criterion => criterion.isMet(evidence))!;
        return { status: met.status, why: met.why(evidence) };
    }
}

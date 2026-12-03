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
 * Why a calibrated item is calibrated: its agreement, then what settled each dimension. Where there were enough
 * held-out fails, that it caught them; where too few, that its fail examples are all right, and that it caught the few
 * there were. The pass clause is added only where there were too few held-out passes, so an item settled by held-out
 * verdicts alone reads as it did before examples existed.
 */
const calibratedWhy = (minFails: number, minPasses: number) => (evidence: ItemEvidence): string => {
    const caught = `fails ${ evidence.heldOutFailsCaught } of the held-out runs the reviewer failed`;
    const failExamples = evidence.examples?.fail.of ?? 0;
    const fails = evidence.heldOutFailsCaught.of < minFails
        ? `gets every one of its ${ plural(failExamples, 'fail example') } right${ evidence.heldOutFailsCaught.of > 0 ? `, and ${ caught }` : '' }`
        : caught;
    const passExamples = evidence.examples?.pass.of ?? 0;
    const passes = evidence.heldOutPassesKept.of < minPasses
        ? `, and gets every one of its ${ plural(passExamples, 'pass example') } right`
        : '';
    return `agrees with ${ evidence.heldOut } held-out verdicts, and ${ fails }${ passes }`;
};

/**
 * The calibration's protocol, decided before the judge scores anything, as the README's "Calibrating the judge" says:
 * how many sessions judge each run, and when an item counts as calibrated. Its decision is the first of its criteria
 * that an item meets, in order; the last, calibrated, is met by any item that gets that far. Examples settle a
 * dimension the held-out verdicts can't: an item short on held-out fails is calibrated when every one of its fail
 * examples is right, one short on held-out passes when every one of its pass examples is right, and one short on both
 * needs both; an item with no examples of a verdict it's short on isn't decided by them.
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
                // when there are enough held-out fails to judge by, it has to catch them; too few, and the fail
                // examples decide the fails dimension instead, below
                status: 'not calibrated',
                isMet: ({ heldOutFailsCaught }) => heldOutFailsCaught.of >= minFails && ! heldOutFailsCaught.isAtLeast(caught.fraction),
                why: ({ heldOutFailsCaught }) => `fails ${ heldOutFailsCaught } of the held-out runs the reviewer failed, under ${ caught.words }`,
            },
            {
                // too few held-out fails to show it tells a failure, and the fail examples don't make up for it: either
                // it gets them wrong, or it missed the few held-out fails there were, which no example can excuse
                status: 'calibrated against false alarms only',
                isMet: evidence => evidence.heldOutFailsCaught.of < minFails && ! (allRight(evidence, 'fail') && evidence.heldOutFailsCaught.isAtLeast(caught.fraction)),
                why: evidence => `the reviewer failed it in ${ plural(evidence.heldOutFailsCaught.of, 'held-out verdict') }, fewer than ${ minFails }, so the agreement can't show that the judge tells a failure`
                    + (allRight(evidence, 'fail') ? `, and it fails ${ evidence.heldOutFailsCaught } of them` : ''),
            },
            {
                // too few held-out passes to show it tells a pass, and the pass examples don't make up for it
                status: 'calibrated against misses only',
                isMet: evidence => evidence.heldOutPassesKept.of < minPasses && ! allRight(evidence, 'pass'),
                why: ({ heldOutPassesKept }) => `the reviewer passed it in ${ plural(heldOutPassesKept.of, 'held-out verdict') }, fewer than ${ minPasses }, so the agreement can't show that the judge tells a pass`,
            },
            {
                // both dimensions hold: either enough held-out verdicts, or, where too few, all of that verdict's examples right
                status: 'calibrated',
                isMet: () => true,
                why: calibratedWhy(minFails, minPasses),
            },
        ];
    }

    /** The item's status, and why, from the first criterion it meets */
    decide(evidence: ItemEvidence): { status: CalibrationStatus, why: string } {
        const met = this.criteria.find(criterion => criterion.isMet(evidence))!;
        return { status: met.status, why: met.why(evidence) };
    }
}

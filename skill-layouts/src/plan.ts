// What the run command runs: every case, by every agent, as many times as it's repeated, in a random order, so that
// whatever changes over the evaluation, such as the time of day or the models' load, falls on every agent and case
// alike. Each run gets a random ID, which names its directories.
import { randomBytes, randomInt } from 'node:crypto';

import type { Agent } from './agents/index.ts';
import type { PlannedRun } from './results/schemas.ts';

/** Where the plan's randomness comes from: the runs' IDs, and their order */
export interface Randomness {
    /** An ID for a run: a name, without a slash, and not . or .. */
    id(): string;
    /** `items`, in a random order */
    shuffled<T>(items: readonly T[]): T[];
}

/** Randomness from node:crypto: 8 hexadecimal digits for an ID, and a Fisher-Yates shuffle */
export const cryptoRandomness: Randomness = {
    id: () => randomBytes(4).toString('hex'),
    shuffled: <T>(items: readonly T[]): T[] => {
        const copy = [ ...items ];
        for (let index = copy.length - 1; index > 0; index--) {
            const other = randomInt(index + 1);
            [ copy[index], copy[other] ] = [ copy[other], copy[index] ];
        }
        return copy;
    },
};

export class Planner {

    private readonly randomness: Randomness;

    constructor(randomness: Randomness) {
        this.randomness = randomness;
    }

    /** A run for every case, agent and repeat, in a random order, numbered from 1, each with an ID of its own */
    plan({ cases, agents, repeats }: { cases: readonly string[], agents: readonly Agent[], repeats: number }): PlannedRun[] {
        if (cases.length === 0) {
            throw new Error('nothing to run: no cases');
        }
        if (agents.length === 0) {
            throw new Error('nothing to run: no agents');
        }
        if (! Number.isInteger(repeats) || repeats < 1) {
            throw new Error(`repeats is ${ repeats }, not a whole number, 1 or more`);
        }
        const runs = cases.flatMap(name => agents.flatMap(agent => Array.from({ length: repeats }, (_, index) => ({ case: name, agent, repeat: index + 1 }))));
        const taken = new Set<string>();
        const idOf = (): string => {
            let id = this.randomness.id();
            while (taken.has(id)) {
                id = this.randomness.id();
            }
            taken.add(id);
            return id;
        };
        return this.randomness.shuffled(runs).map((run, index) => ({ id: idOf(), ...run, order: index + 1 }));
    }
}

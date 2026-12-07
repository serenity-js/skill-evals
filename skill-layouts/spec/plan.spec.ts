import { describe, expect, it } from 'vitest';

import { Planner, type Randomness } from '../src/plan.ts';
import { Plan } from '../src/results/schemas.ts';
import { problemsIn } from '../src/schemas/problems.ts';

/** Randomness that gives the IDs it's given, in turn, and shuffles by reversing */
function scripted(ids: string[]): Randomness {
    let next = 0;
    return {
        id: () => ids[next++ % ids.length],
        shuffled: items => [ ...items ].reverse(),
    };
}

describe('a plan', () => {

    const cases = [ 'greet-a-visitor', 'greet-a-guest' ];

    it('has a run for every case, agent and repeat, once each', () => {
        const runs = new Planner(scripted([ 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8' ])).plan({ cases, agents: [ 'kiro', 'copilot' ], repeats: 2 });

        expect(runs.map(({ case: name, agent, repeat }) => `${ name } ${ agent } ${ repeat }`).sort()).toEqual([
            'greet-a-guest copilot 1', 'greet-a-guest copilot 2', 'greet-a-guest kiro 1', 'greet-a-guest kiro 2',
            'greet-a-visitor copilot 1', 'greet-a-visitor copilot 2', 'greet-a-visitor kiro 1', 'greet-a-visitor kiro 2',
        ]);
    });

    it('runs them in the order the randomness shuffles them into, numbered from 1', () => {
        const runs = new Planner(scripted([ 'a1', 'a2' ])).plan({ cases: [ 'greet-a-visitor' ], agents: [ 'kiro', 'copilot' ], repeats: 1 });

        expect(runs.map(({ agent, order }) => ({ agent, order }))).toEqual([ { agent: 'copilot', order: 1 }, { agent: 'kiro', order: 2 } ]);
    });

    it('gives every run an ID of its own, even when the randomness gives one twice', () => {
        const runs = new Planner(scripted([ 'a1', 'a1', 'a2' ])).plan({ cases: [ 'greet-a-visitor' ], agents: [ 'kiro', 'copilot' ], repeats: 1 });

        expect(runs.map(({ id }) => id)).toEqual([ 'a1', 'a2' ]);
    });

    it('is what plan.json holds', () => {
        const runs = new Planner(scripted([ 'a1', 'a2' ])).plan({ cases, agents: [ 'kiro' ], repeats: 1 });

        expect(problemsIn(Plan, runs, 'plan.json')).toEqual([]);
    });

    it('refuses to plan no runs, or a repeat that is not a whole number of 1 or more', () => {
        const planner = new Planner(scripted([ 'a1' ]));

        expect(() => planner.plan({ cases: [], agents: [ 'kiro' ], repeats: 1 })).toThrow('nothing to run: no cases');
        expect(() => planner.plan({ cases, agents: [], repeats: 1 })).toThrow('nothing to run: no agents');
        expect(() => planner.plan({ cases, agents: [ 'kiro' ], repeats: 0 })).toThrow('repeats is 0, not a whole number, 1 or more');
    });
});

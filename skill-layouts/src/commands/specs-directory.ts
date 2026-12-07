// What both commands do with the specs directory they're given: read it, refuse it with every problem when it isn't
// valid, and say so on the console.
import { run } from '../child-processes.ts';
import { gitDirectoryDiff } from '../rules.ts';
import { Specs } from '../specs.ts';

export const log = (message: string): void => console.log(`eval:skill-layouts: ${ message }`);

/** The specs directory, read; it throws with every problem, each with its file, when there's any. */
export function validSpecs(directory: string): Specs {
    const specs = Specs.read(directory, gitDirectoryDiff(run));
    const problems = specs.validate();
    if (problems.length > 0) {
        throw new Error(specsProblems(directory, problems));
    }
    return specs;
}

export const counted = (count: number, thing: string) => `${ count } ${ thing }${ count === 1 ? '' : 's' }`;

/** Every problem of a specs directory, each with its file, as validate lists them */
function specsProblems(directory: string, problems: readonly string[]): string {
    return [ `${ directory } has ${ counted(problems.length, 'problem') }:`, ...problems.map(problem => `  ${ problem }`) ].join('\n');
}

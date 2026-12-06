// The checks of the files the harness reads, such as a specs directory's and config.json, field by field. A check
// reports every field that's wrong, not just the first, each with its path and the file, so a file can be fixed in one
// go, rather than failing with a TypeError somewhere further on.
import { readFileSync } from 'node:fs';

/** Checks a value, at a path in a file, and throws, naming both, when it isn't what the harness expects. */
export type Check = (value: unknown, path: string, file: string) => void;

const shown = (value: unknown) => {
    const json = JSON.stringify(value);
    return json.length > 60 ? `${ json.slice(0, 60) }…` : json;
};

/** What's wrong with a file: every field that isn't what the harness expects, one per line, each with its path. */
export class Invalid extends Error {

    readonly problems: readonly string[];

    constructor(problems: readonly string[]) {
        super(problems.join('\n'));
        this.problems = problems;
    }
}

function invalid(file: string, path: string, value: unknown, expected: string): never {
    throw new Invalid([ value === undefined
        ? `${ file }: ${ path } is missing`
        : `${ file }: ${ path } is ${ shown(value) }, not ${ expected }` ]);
}

/** Runs every check, and throws what all of them found wrong, rather than only what the first did. */
function every(checks: Array<() => void>): void {
    const problems = checks.flatMap(check => {
        try {
            check();
            return [];
        }
        catch (error) {
            if (error instanceof Invalid) {
                return error.problems;
            }
            throw error;
        }
    });
    if (problems.length > 0) {
        throw new Invalid(problems);
    }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && ! Array.isArray(value);

export const expecting = (expected: string, ok: (value: unknown) => boolean): Check => (value, path, file) => {
    if (! ok(value)) {
        invalid(file, path, value, expected);
    }
};

export const aString = expecting('a string', value => typeof value === 'string');
export const oneOf = (values: readonly string[]) =>
    expecting(`one of ${ values.join(', ') }`, value => typeof value === 'string' && values.includes(value));

const at = (path: string, key: string) => path ? `${ path }.${ key }` : key;

export function listOf(check: Check): Check {
    return (value, path, file) => {
        if (! Array.isArray(value)) {
            invalid(file, path || 'the file', value, 'a list');
        }
        every(value.map((item, index) => () => check(item, `${ path }[${ index }]`, file)));
    };
}

/** An object with the required fields, and the optional ones, which are checked when they're there. */
export function fields(required: Record<string, Check>, optional: Record<string, Check> = {}): Check {
    return (value, path, file) => {
        if (! isObject(value)) {
            invalid(file, path || 'the file', value, 'an object');
        }
        every([
            ...Object.entries(required).map(([ key, check ]) => () => check(value[key], at(path, key), file)),
            ...Object.entries(optional).filter(([ key ]) => value[key] !== undefined).map(([ key, check ]) => () => check(value[key], at(path, key), file)),
        ]);
    };
}

/** As `fields`, refusing any other field too, such as a misspelt optional one, which `fields` would ignore. */
export function onlyFields(required: Record<string, Check>, optional: Record<string, Check> = {}): Check {
    const known = [ ...Object.keys(required), ...Object.keys(optional) ];
    return (value, path, file) => every([
        () => fields(required, optional)(value, path, file),
        ...Object.keys(isObject(value) ? value : {}).filter(key => ! known.includes(key)).map(key => () => {
            throw new Invalid([ `${ file }: ${ at(path, key) } isn't a field it takes: ${ known.join(', ') }` ]);
        }),
    ]);
}

/** An object whose keys are anything, such as run IDs, and whose values each pass the check. */
export function entriesOf(check: Check): Check {
    return (value, path, file) => {
        if (! isObject(value)) {
            invalid(file, path || 'the file', value, 'an object');
        }
        every(Object.entries(value).map(([ key, entry ]) => () => check(entry, at(path, key), file)));
    };
}

/** `text`, the contents of `file`, parsed; or an error that names the file. */
export function parseJson(text: string, file: string): unknown {
    try {
        return JSON.parse(text);
    }
    catch (error) {
        throw new Error(`${ file } isn't JSON: ${ (error as Error).message }`);
    }
}

/** `value`, the contents of `file`, when it passes the check; or an error that names the field and the file. */
export function validated<T>(value: unknown, check: Check, file: string): T {
    check(value, '', file);
    return value as T;
}

/** What's wrong with `value`, the contents of `file`, by the check: every problem, or none. */
export function problemsIn(value: unknown, check: Check, file: string): string[] {
    try {
        check(value, '', file);
        return [];
    }
    catch (error) {
        if (error instanceof Invalid) {
            return [ ...error.problems ];
        }
        throw error;
    }
}

export function read<T>(file: string, check: Check): T {
    return validated<T>(parseJson(readFileSync(file, 'utf8'), file), check, file);
}

/**
 * A commit, as the files the harness reads name one: hexadecimal, and nothing else. That's what keeps it out of the
 * syntax a command would read it as something other than an object: no `-` to make it an option, which
 * `git archive --output=<file>` would answer by truncating that file before failing, and no `:`, `..` or `@{` to make
 * it a path or another revision. It takes any length, since how far a commit is abbreviated says nothing about that,
 * and the files the harness reads include conditions.json of rounds recorded before it pinned full ones.
 */
export const aCommit = expecting('a commit SHA, as hexadecimal', value => typeof value === 'string' && /^[0-9a-f]+$/.test(value));

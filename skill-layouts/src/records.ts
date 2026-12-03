// Reading the files the harness writes and reads back: mapping.json, each run's result.json, the reviewer's
// scores.json, conditions.json and config.json. results.ts says where they are. Each is checked where it's read, so a missing or wrong field stops the harness with
// the field's name and the file, rather than with a TypeError somewhere further on, or a wrong summary. A check reports
// every field that's wrong, not just the first, so that a specs directory's files can be fixed in one go.
import { existsSync, readFileSync } from 'node:fs';

import type { Conditions } from './conditions.ts';
import { LAYOUTS } from './layouts.ts';
import { type Agent, AGENTS, type PlannedRun, type ReviewScores } from './review.ts';
import type { Config, RunRecord } from './runs.ts';
import { isSafeName } from './working-copy-paths.ts';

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
const aNumber = expecting('a number', value => typeof value === 'number' && Number.isFinite(value));
const aBoolean = expecting('true or false', value => typeof value === 'boolean');
const minutes = expecting('a number of minutes, more than 0', value => typeof value === 'number' && value > 0);
const aPort = expecting('a port, 1 to 65535', value => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65_535);
const aRepeat = expecting('a whole number, 1 or more', value => Number.isInteger(value) && (value as number) >= 1);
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

function read<T>(file: string, check: Check): T {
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

/**
 * A name of its own, which the harness joins onto a directory it builds and deletes, such as a run's id. Without this,
 * an id of `../..` would reach a recursive delete outside the harness's work directory.
 */
const aName = expecting('a name of its own, without a path separator', value => typeof value === 'string' && isSafeName(value));

const PLAN = listOf(fields({ id: aName, agent: oneOf(AGENTS), layout: oneOf(LAYOUTS), request: aString, repeat: aRepeat }));

const OUTCOMES = [ 'correct', 'incorrect', 'network-failure', 'agent-failure' ] as const;
const VERDICTS = [ 'pass', 'fail', 'n/a' ] as const;
const names = listOf(aString);
const aCount = fields({ agent: aNumber, checks: aNumber });

// the fields every result.json has, from the first pilot's on, and those results scored by earlier versions of the
// harness may not have, or that only some runs have
const RECORD = fields(
    {
        id: aString,
        outcome: oneOf(OUTCOMES),
        checks: listOf(fields({ item: aString, verdict: oneOf(VERDICTS) })),
        skillReads: listOf(fields({ file: aString })),
        tokens: fields({ input: aNumber, cacheRead: aNumber, cacheWrite: aNumber, output: aNumber }),
        durationMs: aNumber,
        timedOut: aBoolean,
        modelUnreported: aBoolean,
    },
    {
        loading: fields({ right: aBoolean }),
        costUsd: aNumber,
        tokensReported: aBoolean,
        credits: aNumber,
        premiumRequests: aNumber,
        autoMode: fields({ availableModels: names }),
        completedToolCalls: aNumber,
        shellCommands: names,
        checksSandboxed: aBoolean,
        agentEnvironment: names,
        serverRequests: aCount,
        models: names,
        modelAnswered: aBoolean,
        model: aString,
    },
);

const SCORES = entriesOf(entriesOf(aString));

// every field is optional, and checked when it's there: the recorded rounds have no shared.fixtures, results from
// before the local API server have no shared.apiServer, and some from before agents were recorded have no agents
const CONDITIONS = fields({ shared: fields({}, {
    template: fields({ commit: aCommit }),
    serenityJs: fields({ commit: aCommit }),
    requests: aString,
    skills: entriesOf(aString),
    lockfiles: entriesOf(aString),
    apiServer: fields({ port: aPort }),
    fixtures: entriesOf(aString),
}) }, {
    agents: entriesOf(fields({ model: aString, version: aString })),
});

const CONFIG = fields({
    models: fields(Object.fromEntries(AGENTS.map(agent => [ agent, aString ]))),
    template: fields({ commit: aCommit }),
    apiServer: fields({ port: aPort }),
    judge: fields({ agent: oneOf(AGENTS), model: aString }),
    runTimeoutMinutes: minutes,
    testTimeoutMinutes: minutes,
});

/** The runs planned in a mode's mapping.json, of the given agents only. */
export function readMapping(file: string, agents: readonly Agent[] = AGENTS): PlannedRun[] {
    return read<PlannedRun[]>(file, PLAN).filter(run => agents.includes(run.agent));
}

/** A run's result.json. */
export function readRecord(file: string): RunRecord {
    return read<RunRecord>(file, RECORD);
}

/** The reviewer's scores.json, or no scores, before there is one. Whether each is a verdict is the summary's to say. */
export function readScores(file: string): ReviewScores {
    return existsSync(file) ? read<ReviewScores>(file, SCORES) : {};
}

/** A mode's conditions.json. */
export function readConditions(file: string): Conditions {
    return read<Conditions>(file, CONDITIONS);
}

/** The evaluation's config.json. */
export function readConfig(file: string): Config {
    return read<Config>(file, CONFIG);
}

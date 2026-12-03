import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { rescoreChecks, summariseResults, writeFixtures } from '../src/cli.ts';
import { compareResults } from '../src/compare.ts';
import { aString, fields, listOf, onlyFields, problemsIn, readConditions, readRecord, readScores } from '../src/records.ts';
import { readPlan } from '../src/results.ts';
import type { PlannedRun } from '../src/review.ts';
import { loadConfig } from '../src/runs.ts';

const kiroRun: PlannedRun = { id: 'aaaa0001', agent: 'kiro', layout: 'b', request: '11-add-to-messy-code', repeat: 1 };
const copilotRun: PlannedRun = { id: 'bbbb0001', agent: 'copilot', layout: 'none', request: '11-add-to-messy-code', repeat: 1 };

// the fields every result.json has, from the first pilot's on, and that the summary reads from each
const record = {
    id: 'aaaa0001', outcome: 'correct', checks: [ { item: 'checks', verdict: 'pass', evidence: [] } ], skillReads: [],
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, durationMs: 1, timedOut: false, modelUnreported: false,
};

describe('the files the harness reads', () => {

    let directory: string;
    const write = (name: string, content: unknown) => {
        const file = join(directory, name);
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
        return file;
    };

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'skill-layouts-records-'));
    });
    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    describe('readPlan', () => {

        it("reads mapping.json's planned runs, of the given agents only", () => {
            write('mapping.json', [ kiroRun, copilotRun ]);

            expect(readPlan(directory)).toEqual([ kiroRun, copilotRun ]);
            expect(readPlan(directory, [ 'copilot' ])).toEqual([ copilotRun ]);
        });

        it("names the file when it isn't JSON", () => {
            const file = write('mapping.json', '[ { "id": ');

            expect(() => readPlan(directory)).toThrow(new RegExp(`^${ file } isn't JSON: `));
        });

        it("names the file when it isn't a list", () => {
            const file = write('mapping.json', { runs: [ kiroRun ] });

            expect(() => readPlan(directory)).toThrow(`${ file }: the file is {"runs":[{"id":"aaaa0001","agent":"kiro","layout":"b","reque…, not a list`);
        });

        it.each([
            [ 'a missing id', { ...kiroRun, id: undefined }, '[0].id is missing' ],
            [ 'an agent that is not one', { ...kiroRun, agent: 'claude' }, '[0].agent is "claude", not one of kiro, copilot' ],
            [ 'a layout that is not one', { ...kiroRun, layout: 'd' }, '[0].layout is "d", not one of none, a, b, c' ],
            [ 'a missing request', { ...kiroRun, request: undefined }, '[0].request is missing' ],
            [ 'a repeat that is not a whole number', { ...kiroRun, repeat: '1' }, '[0].repeat is "1", not a whole number, 1 or more' ],
            // the harness names a directory it builds and deletes after a run's id, so an id that isn't a name of its own could escape it
            [ 'an id that could leave the directory named after it', { ...kiroRun, id: '../../escape' }, '[0].id is "../../escape", not a name of its own, without a path separator' ],
        ])('names the field and the file for %s', (_, run, problem) => {
            const file = write('mapping.json', [ run ]);

            expect(() => readPlan(directory)).toThrow(`${ file }: ${ problem }`);
        });
    });

    describe('readRecord', () => {

        it('reads a run\'s result.json', () => {
            const file = write('result.json', record);

            expect(readRecord(file)).toEqual(record);
        });

        it.each([
            [ 'a missing outcome', { ...record, outcome: undefined }, 'outcome is missing' ],
            [ 'an outcome that is not one', { ...record, outcome: 'passed' }, 'outcome is "passed", not one of correct, incorrect, network-failure, agent-failure' ],
            [ 'checks that are not a list', { ...record, checks: {} }, 'checks is {}, not a list' ],
            [ 'a verdict that is not one', { ...record, checks: [ { item: 'checks', verdict: 'ok', evidence: [] } ] }, 'checks[0].verdict is "ok", not one of pass, fail, n/a' ],
            [ 'missing skill reads', { ...record, skillReads: undefined }, 'skillReads is missing' ],
            [ 'a skill read without its file', { ...record, skillReads: [ { via: 'read' } ] }, 'skillReads[0].file is missing' ],
            [ 'a duration that is not a number', { ...record, durationMs: '1' }, 'durationMs is "1", not a number' ],
            [ 'a missing duration', { ...record, durationMs: undefined }, 'durationMs is missing' ],
            [ 'missing tokens', { ...record, tokens: undefined, tokensReported: true }, 'tokens is missing' ],
            [ 'tokens without their output', { ...record, tokens: { input: 0, cacheRead: 0, cacheWrite: 0 } }, 'tokens.output is missing' ],
            [ 'a missing timeout', { ...record, timedOut: undefined }, 'timedOut is missing' ],
            [ 'a missing model unreported', { ...record, modelUnreported: undefined }, 'modelUnreported is missing' ],
            [ 'models that are not names', { ...record, models: [ 1 ] }, 'models[0] is 1, not a string' ],
            [ 'a timeout that is not true or false', { ...record, timedOut: 'no' }, 'timedOut is "no", not true or false' ],
        ])('names the field and the file for %s', (_, content, problem) => {
            const file = write('result.json', content);

            expect(() => readRecord(file)).toThrow(`${ file }: ${ problem }`);
        });
    });

    describe('every field that is wrong', () => {

        it('is reported, not just the first', () => {
            const file = write('result.json', { ...record, durationMs: '1', timedOut: undefined, models: [ 1, 'claude', 2 ] });

            expect(() => readRecord(file)).toThrow([
                `${ file }: durationMs is "1", not a number`,
                `${ file }: timedOut is missing`,
                `${ file }: models[0] is 1, not a string`,
                `${ file }: models[2] is 2, not a string`,
            ].join('\n'));
        });

        it('is listed by problemsIn, one per field', () => {
            const check = fields({ name: aString, tags: listOf(aString) });

            expect(problemsIn({ name: 'a', tags: [ 'b' ] }, check, 'case.json')).toEqual([]);
            expect(problemsIn({ tags: [ 1 ] }, check, 'case.json')).toEqual([ 'case.json: name is missing', 'case.json: tags[0] is 1, not a string' ]);
        });

        it('includes a field onlyFields doesn\'t take, such as a misspelt optional one', () => {
            const check = onlyFields({ name: aString }, { tags: listOf(aString) });

            expect(problemsIn({ name: 'a', tag: [ 'b' ] }, check, 'case.json')).toEqual([ "case.json: tag isn't a field it takes: name, tags" ]);
            expect(problemsIn({ name: 'a', tag: [ 'b' ] }, fields({ name: aString }, { tags: listOf(aString) }), 'case.json')).toEqual([]);
        });
    });

    describe('readScores', () => {

        it("reads the reviewer's scores, and none where there's no scores.json yet", () => {
            const file = write('scores.json', { aaaa0001: { structure: 'pass', checks: '' } });

            expect(readScores(file)).toEqual({ aaaa0001: { structure: 'pass', checks: '' } });
            expect(readScores(join(directory, 'no-such', 'scores.json'))).toEqual({});
        });

        it.each([
            [ 'a list', [], 'the file is [], not an object' ],
            [ "a run's scores that are not an object", { aaaa0001: 'pass' }, 'aaaa0001 is "pass", not an object' ],
            [ 'a verdict that is not a string', { aaaa0001: { structure: true } }, 'aaaa0001.structure is true, not a string' ],
        ])('names the field and the file for %s', (_, content, problem) => {
            const file = write('scores.json', content);

            expect(() => readScores(file)).toThrow(`${ file }: ${ problem }`);
        });
    });

    describe('readConditions', () => {

        const shared = {
            template: { commit: '2315e1e' }, serenityJs: { commit: '93273d6' }, requests: 'sha256:aaaa', skills: { b: 'sha256:2222' },
            lockfiles: { b: 'sha256:6666' }, apiServer: { port: 4170 }, fixtures: { precision: 'sha256:7777' },
        };

        it('reads conditions.json, as the evaluation saves it', () => {
            const file = write('conditions.json', { shared, agents: { kiro: { model: 'claude-sonnet-5.5', version: 'kiro-cli 3.5.0' } } });

            expect(readConditions(file)).toEqual({ shared, agents: { kiro: { model: 'claude-sonnet-5.5', version: 'kiro-cli 3.5.0' } } });
        });

        it('reads those of earlier versions of the harness: with an abbreviated commit, without fixtures, as the recorded rounds have, without the local API server, or without agents', () => {
            const { fixtures: _fixtures, ...withoutFixtures } = shared;

            expect(readConditions(write('conditions.json', { shared: withoutFixtures, agents: {} }))).toEqual({ shared: withoutFixtures, agents: {} });
            expect(readConditions(write('conditions.json', { shared: { template: { commit: 'abc' }, requests: 'sha256:aaaa' }, agents: {} })))
                .toEqual({ shared: { template: { commit: 'abc' }, requests: 'sha256:aaaa' }, agents: {} });
            expect(readConditions(write('conditions.json', { shared }))).toEqual({ shared });
        });

        it.each([
            [ 'no shared conditions', { agents: {} }, 'shared is missing' ],
            [ 'a template that is not an object', { shared: { ...shared, template: 'abc' } }, 'shared.template is "abc", not an object' ],
            [ 'a port that is not one', { shared: { ...shared, apiServer: { port: '4170' } } }, 'shared.apiServer.port is "4170", not a port, 1 to 65535' ],
            [ "an agent's conditions without a version", { shared, agents: { kiro: { model: 'claude-sonnet-5.5' } } }, 'agents.kiro.version is missing' ],
            // the commit is the tree-ish of a git archive, and an option in its place would write where the option says
            [ 'a template commit that is an option rather than a SHA', { shared: { ...shared, template: { commit: '--output=/tmp/anywhere' } } }, 'shared.template.commit is "--output=/tmp/anywhere", not a commit SHA, as hexadecimal' ],
            [ 'a serenity-js commit that is not a SHA', { shared: { ...shared, serenityJs: { commit: 'HEAD' } } }, 'shared.serenityJs.commit is "HEAD", not a commit SHA, as hexadecimal' ],
        ])('names the field and the file for %s', (_, content, problem) => {
            const file = write('conditions.json', content);

            expect(() => readConditions(file)).toThrow(`${ file }: ${ problem }`);
        });
    });

    describe('loadConfig', () => {

        const config = { models: { kiro: 'claude-sonnet-5.5', copilot: 'auto' }, template: { commit: 'abc' }, apiServer: { port: 4170 }, judge: { agent: 'kiro', model: 'claude-sonnet-5.5' }, runTimeoutMinutes: 30, testTimeoutMinutes: 10 };

        it('reads config.json', () => {
            write('config.json', config);

            expect(loadConfig(directory)).toEqual(config);
        });

        it.each([
            [ "a missing agent's model", { ...config, models: { kiro: 'claude-sonnet-5.5' } }, 'models.copilot is missing' ],
            [ 'a missing template commit', { ...config, template: {} }, 'template.commit is missing' ],
            [ 'a port that is not one', { ...config, apiServer: { port: '4170' } }, 'apiServer.port is "4170", not a port, 1 to 65535' ],
            [ 'a timeout that is not a number of minutes', { ...config, runTimeoutMinutes: 0 }, 'runTimeoutMinutes is 0, not a number of minutes, more than 0' ],
            [ 'a judge that is not an agent', { ...config, judge: { agent: 'claude', model: 'claude-sonnet-5.5' } }, 'judge.agent is "claude", not one of kiro, copilot' ],
            [ "a missing judge's model", { ...config, judge: { agent: 'kiro' } }, 'judge.model is missing' ],
        ])('names the field and the file for %s', (_, content, problem) => {
            const file = write('config.json', content);

            expect(() => loadConfig(directory)).toThrow(`${ file }: ${ problem }`);
        });
    });

    describe('where the results are read', () => {

        it('--compare names the field and the file of a result.json it cannot use', () => {
            write('mapping.json', [ kiroRun ]);
            const file = write(`runs/${ kiroRun.id }/result.json`, { ...record, skillReads: undefined });

            expect(() => compareResults(directory)).toThrow(`${ file }: skillReads is missing`);
        });

        it('--compare names the field and the file of a mapping.json it cannot use', () => {
            const file = write('mapping.json', [ { ...kiroRun, layout: undefined } ]);

            expect(() => compareResults(directory)).toThrow(`${ file }: [0].layout is missing`);
        });

        it('--rescore-checks names the field and the file of a conditions.json it cannot use, rather than failing with a TypeError', () => {
            write('mapping.json', [ kiroRun ]);
            const file = write('conditions.json', { shared: { template: 'abc' }, agents: {} });

            expect(() => rescoreChecks(directory, { work: join(directory, 'work'), template: join(directory, 'template') }))
                .toThrow(`${ file }: shared.template is "abc", not an object`);
        });

        it('--rescore-checks says when conditions.json has no template commit for the working copies it rebuilds', () => {
            write('mapping.json', [ kiroRun ]);
            const file = write('conditions.json', { shared: { requests: 'sha256:aaaa' }, agents: {} });

            expect(() => rescoreChecks(directory, { work: join(directory, 'work'), template: join(directory, 'template') }))
                .toThrow(`${ file }: shared.template is missing`);
        });

        it('the evaluation names the field and the file of a conditions.json it cannot use, when it writes fixtures.json', () => {
            const file = write('conditions.json', { shared: {}, agents: { kiro: 'claude-sonnet-5.5' } });

            expect(() => writeFixtures(directory, { examples: [] })).toThrow(`${ file }: agents.kiro is "claude-sonnet-5.5", not an object`);
        });

        it('--summarise names the file of a scores.json it cannot use', () => {
            write('mapping.json', [ kiroRun ]);
            write(`runs/${ kiroRun.id }/result.json`, record);
            const file = write('review/scores.json', { [kiroRun.id]: 'pass' });

            expect(() => summariseResults(directory)).toThrow(`${ file }: aaaa0001 is "pass", not an object`);
        });
    });
});

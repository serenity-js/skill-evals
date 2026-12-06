import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.ts';
import { aString, fields, listOf, onlyFields, problemsIn, read } from '../src/records.ts';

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

    describe('every field that is wrong', () => {

        it('is reported, not just the first', () => {
            const file = write('case.json', { tags: [ 1, 'a', 2 ] });

            expect(() => read(file, fields({ name: aString, tags: listOf(aString) }))).toThrow([
                `${ file }: name is missing`,
                `${ file }: tags[0] is 1, not a string`,
                `${ file }: tags[2] is 2, not a string`,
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

        it("names the file when it isn't JSON", () => {
            const file = write('case.json', '{ not json');

            expect(() => read(file, fields({ name: aString }))).toThrow(`${ file } isn't JSON`);
        });
    });

    describe('loadConfig', () => {

        const config = { models: { kiro: 'claude-sonnet-5.5', copilot: 'auto' }, apiServer: { port: 4170 }, runTimeoutMinutes: 30, testTimeoutMinutes: 10 };

        it('reads config.json', () => {
            write('config.json', config);

            expect(loadConfig(directory)).toEqual(config);
        });

        it('reads the harness\'s own', () => {
            expect(Object.keys(loadConfig())).toEqual([ 'models', 'apiServer', 'runTimeoutMinutes', 'testTimeoutMinutes' ]);
        });

        it.each([
            [ "a missing agent's model", { ...config, models: { kiro: 'claude-sonnet-5.5' } }, 'models.copilot is missing' ],
            [ 'a port that is not one', { ...config, apiServer: { port: '4170' } }, 'apiServer.port is "4170", not a port, 1 to 65535' ],
            [ 'a timeout that is not a number of minutes', { ...config, runTimeoutMinutes: 0 }, 'runTimeoutMinutes is 0, not a number of minutes, more than 0' ],
        ])('names the field and the file for %s', (_, content, problem) => {
            const file = write('config.json', content);

            expect(() => loadConfig(directory)).toThrow(`${ file }: ${ problem }`);
        });
    });
});

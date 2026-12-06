import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { adapterOf } from '../src/agents/index.ts';
import { run } from '../src/child-processes.ts';
import { hashOf } from '../src/conditions.ts';
import { harnessSkillDirectories } from '../src/harness-skills.ts';
import { nodeFilesystem } from '../src/judging/filesystem.ts';
import { type Request } from '../src/requests.ts';
import { casesAreRequests, type ConversionContext, convertRound, COPILOT_CALL_IDS } from '../src/results/conversion.ts';
import { ResultsDirectory } from '../src/results/results-directory.ts';
import { gitDirectoryDiff } from '../src/rules.ts';
import { Specs } from '../src/specs.ts';

const STREAM = readFileSync(join(import.meta.dirname, 'fixtures', 'kiro-v3.pilot-8e3a4613.jsonl'), 'utf8');
const SKILL_READS = adapterOf('kiro').parseStream(STREAM, { timedOut: false, skills: harnessSkillDirectories() }).skillReads;
const SHA = (digit: string) => `sha256:${ digit.repeat(64) }`;
const REPOSITORY = 'https://github.com/serenity-js/serenity-js-mocha-template';

const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
};
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

/** A result.json as the layouts evaluation wrote it, for a Kiro run */
const originalResult = (id: string, overrides: Record<string, unknown> = {}) => ({
    id, outcome: 'correct', tsc: { exitCode: 0 }, test: { exitCode: 0 },
    loading: { needed: [ 'serenity-js-screenplay/SKILL.md' ], read: [], missing: [ 'serenity-js-screenplay/SKILL.md' ], right: false },
    skillReads: SKILL_READS,
    checks: [
        { item: 'actor-names', verdict: 'pass', evidence: [ 'spec/a.spec.ts:1: actorCalled(Actors.Alice)' ] },
        { item: 'structure', verdict: 'n/a', evidence: [] },
    ],
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, durationMs: 1000, agentExitCode: 0, timedOut: false,
    agentEnvironment: [ 'KIRO_API_KEY', 'PATH' ], serverRequests: { agent: 1, checks: 2 }, checksSandboxed: true,
    completedToolCalls: 4, shellCommands: [ 'npm test' ], testAttempts: 1, unreachable: [], tokensReported: false,
    credits: 0.5, modelUnreported: false, agentVersion: 'kiro-cli 3.5.0', checksRescored: '2026-11-18T14:38:58.031Z',
    models: [ 'claude-sonnet-5.5' ], modelAnswered: true,
    ...overrides,
});

describe('converting a recorded round', () => {

    let root: string;
    let original: string;
    let out: string;

    const lockfile = JSON.stringify({ packages: {
        '': { name: 'template' },
        'node_modules/@serenity-js/core': { version: '3.49.0', resolved: 'file:../../../tarballs/09fdd602/serenity-js-core-3.49.0.tgz', integrity: 'sha512-core' },
        'node_modules/mocha': { version: '12.0.0', resolved: 'https://registry.npmjs.org/mocha/-/mocha-12.0.0.tgz', integrity: 'sha512-mocha' },
    } });

    const context = (): ConversionContext => ({
        specsCommit: 'f'.repeat(40),
        requestHashes: { '9-new-interface': SHA('9') },
        templateRepository: REPOSITORY,
        rulesHash: SHA('c'),
        hidden: [ 'serenity-js-screenplay' ],
        // the guide cites run aaaa0001 under structure only
        guide: { cites: (id, item) => id === 'aaaa0001' && item === 'structure' },
        skills: harnessSkillDirectories(),
        hashOf,
        home: '/home/someone',
        redactions: [ COPILOT_CALL_IDS ],
        user: 'someone',
    });

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-conversion-'));
        original = join(root, 'originals', 'focus');
        out = join(root, 'converted', 'focus');
        const mode = join(original, 'pilot');
        write(join(mode, 'mapping.json'), JSON.stringify([
            { id: 'bbbb0001', agent: 'kiro', layout: 'none', request: '9-new-interface', repeat: 1 },
            { id: 'aaaa0001', agent: 'kiro', layout: 'b', request: '9-new-interface', repeat: 1 },
            // planned, and never run
            { id: 'cccc0001', agent: 'copilot', layout: 'b', request: '9-new-interface', repeat: 1 },
        ]));
        write(join(mode, 'conditions.json'), JSON.stringify({
            shared: {
                template: { commit: '2'.repeat(40) }, serenityJs: { commit: '3'.repeat(40) }, requests: SHA('4'),
                skills: { none: SHA('0'), b: SHA('b') }, lockfiles: { none: SHA('5'), b: SHA('6') }, apiServer: { port: 4170 },
            },
            agents: { kiro: { model: 'claude-sonnet-5.5', version: 'kiro-cli 3.5.0' } },
        }));
        write(join(mode, 'fixtures.json'), JSON.stringify({ serenityJs: { clone: '/home/someone/Projects/serenity-js', commit: '3'.repeat(40) } }));
        write(join(mode, 'review', 'scores.json'), JSON.stringify({ aaaa0001: { 'structure': 'pass', 'actor-names': 'fail', 'grouping': '' }, bbbb0001: { structure: '' } }));
        write(join(mode, 'review', 'aaaa0001.md'), '# the packet\n');
        write(join(mode, 'summary.json'), '{}\n');
        write(join(original, 'pilot.before-rescore-checks.tgz'), 'an archive');
        for (const layout of [ 'none', 'b' ]) {
            write(join(mode, 'layouts', layout, 'package-lock.json'), lockfile);
        }
        for (const id of [ 'aaaa0001', 'bbbb0001' ]) {
            write(join(mode, 'runs', id, 'result.json'), JSON.stringify(originalResult(id, id === 'bbbb0001' ? { loading: undefined } : {})));
            write(join(mode, 'runs', id, 'result.before-reparse.json'), '{}');
            write(join(mode, 'runs', id, 'stream.jsonl'), STREAM);
            write(join(mode, 'runs', id, 'diff.patch'), `the diff of ${ id }\n`);
            write(join(mode, 'runs', id, 'test.1.log'), 'passing\n');
        }
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('makes a results directory for each layout the round ran, with the runs that have a result, in the order the round planned them', () => {
        const converted = convertRound(original, out, context());

        expect(converted).toMatchObject({ name: 'focus', layouts: { none: 1, b: 1 } });
        expect(new ResultsDirectory(join(out, 'b'), nodeFilesystem()).plan()).toEqual([ { id: 'aaaa0001', agent: 'kiro', case: '9-new-interface', repeat: 1, order: 2 } ]);
        expect(new ResultsDirectory(join(out, 'none'), nodeFilesystem()).plan()).toEqual([ { id: 'bbbb0001', agent: 'kiro', case: '9-new-interface', repeat: 1, order: 1 } ]);
    });

    it('writes each result in the results format: the trace and the usage grouped, the loading as a verdict, the patterns\' rules only', () => {
        convertRound(original, out, context());
        const results = new ResultsDirectory(join(out, 'b'), nodeFilesystem());

        expect(results.result('aaaa0001')).toEqual({
            id: 'aaaa0001', agent: 'kiro', case: '9-new-interface', repeat: 1,
            outcome: 'correct', agentFailure: null, agentExitCode: 0, timedOut: false, durationMs: 1000,
            tsc: { exitCode: 0 }, test: { exitCode: 0 }, testAttempts: 1, unreachable: [],
            trace: { agentVersion: 'kiro-cli 3.5.0', models: [ 'claude-sonnet-5.5' ], modelAnswered: true, modelUnreported: false, autoMode: null, completedToolCalls: 4, shellCommands: [ 'npm test' ], skillReads: SKILL_READS },
            usage: { credits: 0.5, premiumRequests: null, nanoAiu: null, costUsd: null, tokens: null },
            loading: { verdict: 'fail', why: "didn't read serenity-js-screenplay/SKILL.md", needed: [ 'serenity-js-screenplay/SKILL.md' ], read: [], missing: [ 'serenity-js-screenplay/SKILL.md' ] },
            verdicts: [ { rule: 'actor-names', by: 'patterns', verdict: 'pass', evidence: [ 'spec/a.spec.ts:1: actorCalled(Actors.Alice)' ] } ],
            environment: { agent: [ 'KIRO_API_KEY', 'PATH' ], checksSandboxed: true, serverRequests: { agent: 1, checks: 2 } },
            rescored: null,
        });
        expect(new ResultsDirectory(join(out, 'none'), nodeFilesystem()).result('bbbb0001').loading).toEqual({ verdict: 'n/a', why: 'the packages shipped no skills', needed: [], read: [], missing: [] });
    });

    it("copies a run's other files byte for byte, and keeps the reviewer's verdicts they gave, held out unless the guide cites them", () => {
        convertRound(original, out, context());

        expect(readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'stream.jsonl'), 'utf8')).toBe(STREAM);
        expect(readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'test.1.log'), 'utf8')).toBe('passing\n');
        expect(json(join(out, 'b', 'reviews.json'))).toEqual({ aaaa0001: { 'structure': { verdict: 'pass', heldOut: false }, 'actor-names': { verdict: 'fail', heldOut: true } } });
        expect(() => readFileSync(join(out, 'none', 'reviews.json'))).toThrow();
        expect(() => readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'result.before-reparse.json'))).toThrow();
    });

    it('records what the runs evaluated, with the saved lockfile under the template it was for', () => {
        convertRound(original, out, context());
        const lockfilePath = join(out, 'b', 'lockfiles', 'serenity-js-mocha-template', 'package-lock.json');

        expect(readFileSync(lockfilePath, 'utf8')).toBe(lockfile);
        expect(new ResultsDirectory(join(out, 'b'), nodeFilesystem()).conditions()).toEqual({
            packages: { kind: 'checkouts', checkouts: [ { path: 'Projects/serenity-js', commit: '3'.repeat(40) } ], tarballs: { '@serenity-js/core': 'sha512-core' } },
            skills: { shipped: true, hash: SHA('b'), hidden: [ 'serenity-js-screenplay' ] },
            specs: { commit: 'f'.repeat(40), cases: { '9-new-interface': { request: SHA('9'), rules: SHA('c') } } },
            templates: { [REPOSITORY]: '2'.repeat(40) },
            lockfiles: { 'serenity-js-mocha-template': hashOf(lockfilePath) },
            apiServer: { port: 4170 },
            agents: { kiro: { model: 'claude-sonnet-5.5', version: 'kiro-cli 3.5.0' } },
        });
        expect(new ResultsDirectory(join(out, 'none'), nodeFilesystem()).conditions()?.skills.shipped).toBe(false);
    });

    it("writes each layout's summary, with the reviewer's verdicts over the patterns'", () => {
        convertRound(original, out, context());

        expect(json(join(out, 'b', 'summary.json'))).toMatchObject({ runs: 1, reviewed: 1, review: { scored: 1, disagreed: 1 }, byAgent: { kiro: { conventions: { count: 1, of: 2 }, loading: { count: 0, of: 1 } } } });
    });

    it('lists every original file once, with its SHA-256, as converted, copied or kept in the originals only, and what it went into', () => {
        const { manifest } = convertRound(original, out, context());
        const of = (path: string) => manifest.find(entry => entry.path === path);

        expect(manifest.map(entry => entry.path)).toEqual([ ...new Set(manifest.map(entry => entry.path)) ].sort());
        // the round's 9 files, and the 5 of each run
        expect(manifest).toHaveLength(9 + 2 * 5);
        expect(of('pilot/mapping.json')).toMatchObject({ as: 'converted', to: [ 'none/plan.json', 'b/plan.json' ] });
        expect(of('pilot/runs/aaaa0001/stream.jsonl')).toEqual({ path: 'pilot/runs/aaaa0001/stream.jsonl', sha256: `sha256:${ createHash('sha256').update(STREAM).digest('hex') }`, as: 'copied', to: [ 'b/runs/aaaa0001/stream.jsonl' ] });
        expect(of('pilot/review/scores.json')).toMatchObject({ as: 'converted', to: [ 'b/reviews.json' ] });
        for (const kept of [ 'pilot.before-rescore-checks.tgz', 'pilot/review/aaaa0001.md', 'pilot/summary.json', 'pilot/runs/aaaa0001/result.before-reparse.json' ]) {
            expect(of(kept)).toMatchObject({ as: 'originals only', to: [] });
        }
        expect(json(join(out, 'manifest.json'))).toEqual(manifest);
    });

    it("records the serenity-js checkout by its path from the home directory, and refuses one outside it, so the results name nobody's home", () => {
        write(join(original, 'pilot', 'fixtures.json'), JSON.stringify({ serenityJs: { clone: '/clones/serenity-js', commit: '3'.repeat(40) } }));

        expect(() => convertRound(original, out, context())).toThrow("the round's serenity-js checkout, /clones/serenity-js, isn't in the home directory, /home/someone, which the converted conditions.json records it from");
        write(join(original, 'pilot', 'fixtures.json'), JSON.stringify({ serenityJs: { clone: '/home/someone', commit: '3'.repeat(40) } }));
        expect(() => convertRound(original, out, context())).toThrow("the round's serenity-js checkout, /home/someone, isn't in the home directory");
    });

    it('refuses a redaction that would replace only its first match, or has nowhere to put its replacement', () => {
        expect(() => convertRound(original, out, { ...context(), redactions: [ { rule: 'r', files: [ 'stream.jsonl' ], pattern: /("apiCallId":")[^"]*(")/ } ] }))
            .toThrow('the redaction r has to be a global pattern, with the value between its two groups');
        expect(() => convertRound(original, out, { ...context(), redactions: [ { rule: 'r', files: [ 'stream.jsonl' ], pattern: /"apiCallId":"[^"]*"/g } ] }))
            .toThrow('the redaction r has to be a global pattern, with the value between its two groups');
    });

    it('redacts what the redactions find in the files it copies, says so in the manifest, and still checks the skill reads', () => {
        // the ID of a call, as Copilot writes it three times, one with an escaped quote, and a previousResponseId of none
        const stream = `${ STREAM }{"type":"assistant.usage","data":{"apiCallId":"c2VjcmV0"}}\n{"type":"model.call_start","data":{"previousResponseId":"c2VjcmV0","next":null}}\n`
            + `{"type":"session.usage_checkpoint","data":{"model_call_id": "a\\"b"}}\n{"type":"model.call_start","data":{"previousResponseId":null,"empty":{"model_call_id":""}}}\n`;
        write(join(original, 'pilot', 'runs', 'aaaa0001', 'stream.jsonl'), stream);
        // a diff that has one too is the agent's change, which is archived as it was reviewed
        write(join(original, 'pilot', 'runs', 'aaaa0001', 'diff.patch'), '+ {"apiCallId":"c2VjcmV0"}\n');

        const { manifest } = convertRound(original, out, context());
        const copy = readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'stream.jsonl'), 'utf8');

        expect(copy).toBe(`${ STREAM }{"type":"assistant.usage","data":{"apiCallId":"[redacted: generic-api-key]"}}\n{"type":"model.call_start","data":{"previousResponseId":"[redacted: generic-api-key]","next":null}}\n`
            + `{"type":"session.usage_checkpoint","data":{"model_call_id": "[redacted: generic-api-key]"}}\n{"type":"model.call_start","data":{"previousResponseId":null,"empty":{"model_call_id":""}}}\n`);
        expect(readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'diff.patch'), 'utf8')).toBe('+ {"apiCallId":"c2VjcmV0"}\n');
        expect(manifest.find(entry => entry.path === 'pilot/runs/aaaa0001/stream.jsonl')).toEqual({
            path: 'pilot/runs/aaaa0001/stream.jsonl', sha256: `sha256:${ createHash('sha256').update(stream).digest('hex') }`, as: 'redacted', to: [ 'b/runs/aaaa0001/stream.jsonl' ],
            redacted: { 'generic-api-key': 3 }, redactedSha256: `sha256:${ createHash('sha256').update(copy).digest('hex') }`,
        });
        expect(manifest.find(entry => entry.path === 'pilot/runs/bbbb0001/stream.jsonl')?.as).toBe('copied');
    });

    describe('the paths the runs had', () => {

        const work = '/home/someone/skill-layouts-work';

        it('writes them relative to the run, in its stream, its logs, its shell commands and the saved lockfile', () => {
            const commands = [ `cd ${ work }/runs/aaaa0001 && npm test`, `cat ${ work }/homes/aaaa0001/home/.npmrc /home/someone/.gitconfig` ];
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('aaaa0001', { shellCommands: commands })));
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'test.1.log'), `at ${ work }/runs/aaaa0001/spec/a.spec.ts:1\nin /home/someone/.npm/_logs\n`);
            write(join(original, 'pilot', 'layouts', 'b', 'package-lock.json'), lockfile.replace('file:../../../tarballs', `file:${ work }/tarballs`));

            convertRound(original, out, context());

            expect(new ResultsDirectory(join(out, 'b'), nodeFilesystem()).result('aaaa0001').trace.shellCommands)
                .toEqual([ 'cd . && npm test', 'cat ../../homes/aaaa0001/home/.npmrc ../../../.gitconfig' ]);
            expect(readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'test.1.log'), 'utf8')).toBe('at ./spec/a.spec.ts:1\nin ../../../.npm/_logs\n');
            expect(readFileSync(join(out, 'b', 'lockfiles', 'serenity-js-mocha-template', 'package-lock.json'), 'utf8')).toContain('"file:../../../tarballs/09fdd602/serenity-js-core-3.49.0.tgz"');
        });

        it("rewrites only the home directory's own paths, keeps a trailing slash, writes the temporary directory as $TMPDIR, and counts each in the manifest", () => {
            const log = [
                `cp -r ${ work }/runs/aaaa0001/spec/ /tmp`,
                `see /home/someonelse/x and ${ work }/runs/aaaa0001/a|${ work }/runs/aaaa0001/b`,
                'in /var/folders/rp/93prf52n7hg86t938y7sr_f00000gn/T/calc-1:',
                `${ work }/runs/aaaa0001/..hidden`,
            ].join('\n');
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'test.1.log'), `${ log }\n`);
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('aaaa0001', { shellCommands: [ `cd ${ work }/runs/aaaa0001` ] })));

            const { manifest } = convertRound(original, out, context());

            expect(readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'test.1.log'), 'utf8')).toBe([
                'cp -r ./spec/ /tmp',
                'see /home/someonelse/x and ./a|./b',
                'in $TMPDIR/calc-1:',
                './..hidden',
                '',
            ].join('\n'));
            expect(manifest.find(entry => entry.path === 'pilot/runs/aaaa0001/test.1.log')?.redacted).toEqual({ 'relative-path': 4, 'temporary-directory': 1 });
        });

        it('refuses a round whose runs had their working copies in two work directories, and one whose home paths name no working copy to make them relative to', () => {
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('aaaa0001', { shellCommands: [ `cd ${ work }/runs/aaaa0001` ] })));
            write(join(original, 'pilot', 'runs', 'bbbb0001', 'result.json'), JSON.stringify(originalResult('bbbb0001', { loading: undefined, shellCommands: [ 'cd /home/someone/other-work/runs/bbbb0001' ] })));
            // a planned run without a result isn't converted, so where its working copy was doesn't count
            write(join(original, 'pilot', 'runs', 'cccc0001', 'stream.jsonl'), '{"cd":"/home/someone/third-work/runs/cccc0001"}\n');

            expect(() => convertRound(original, out, context())).toThrow("the round's runs had their working copies in 2 work directories, other-work, skill-layouts-work, and a round's runs have one");
            write(join(original, 'pilot', 'runs', 'bbbb0001', 'result.json'), JSON.stringify(originalResult('bbbb0001', { loading: undefined })));
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('aaaa0001', { shellCommands: [ 'cat /home/someone/.gitconfig' ] })));
            expect(() => convertRound(original, out, context())).toThrow('pilot/runs/aaaa0001/result.json names /home/someone/.gitconfig, but no run of the round names its working copy, which the conversion writes the paths relative to');
        });

        it("refuses to rewrite a run's diff or reply, which the judge is given, and the reviewer reviewed", () => {
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('aaaa0001', { shellCommands: [ `cd ${ work }/runs/aaaa0001` ] })));
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'reply.md'), `I changed ${ work }/runs/aaaa0001/spec/a.ts\n`);

            expect(() => convertRound(original, out, context())).toThrow('pilot/runs/aaaa0001/reply.md names a path in the home directory, which the conversion would rewrite, changing what the judge is given and the reviewer reviewed');
        });

        it("refuses a stream line that isn't JSON where a tool call's input is streamed, naming the run and the line", () => {
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'stream.jsonl'), `${ STREAM }{"type":"assistant.tool_call_delta","data":{"toolCallId":"c1","inputDelta":"cut off\n`);

            expect(() => convertRound(original, out, context())).toThrow(/^run aaaa0001's stream.jsonl, line \d+, isn't JSON/);
        });

        it('rewrites a path that a stream splits across the events of a tool call, as Copilot streams the input of one', () => {
            const delta = (inputDelta: string) => JSON.stringify({ type: 'assistant.tool_call_delta', data: { toolCallId: 'c1', inputDelta }, ephemeral: true });
            const stream = `${ STREAM }${ delta('*** Update File: /home/so') }\n${ delta(`meone/skill-layouts-work/runs/aaaa0001/spec/a.ts\n`) }\n`;
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'stream.jsonl'), stream);

            convertRound(original, out, context());
            const deltas = readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'stream.jsonl'), 'utf8').split('\n').filter(line => line.includes('tool_call_delta')).map(line => JSON.parse(line).data.inputDelta);

            expect(deltas).toEqual([ '*** Update File: ./spec/a.ts\n', '' ]);
            expect(readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'stream.jsonl'), 'utf8')).not.toMatch(/\/home\/so|meone\//);
        });

        it('writes the owner a long listing shows as user, and refuses a run that still names the user, so the archive can be published', () => {
            write(join(original, 'pilot', 'runs', 'aaaa0001', 'agent.log'), 'drwxr-xr-x@  2 someone  staff  64 spec\n-rw-r--r--   1 someone  staff  9 a.ts\n{"output":"drwxr-xr-x@ 3 someone  staff  96 reports\\ntotal 0\\n-rw-r--r-- 1 someone  staff 1 b"}\n');
            for (const naming of [ 'signed in as someone', 'your files are in /home/someone.', 'cp x /home/someone.bak', 'ssh /home/someone@host', '~/.claude/projects/-home-someone-skill-layouts-work-runs-x', 'url=%2Fhome%2Fsomeone%2Fx', '"\\u002fhome\\u002fsomeone\\u002fx"' ]) {
                write(join(original, 'pilot', 'runs', 'bbbb0001', 'agent.log'), `${ naming }\n`);
                rmSync(out, { recursive: true, force: true });
                expect(() => convertRound(original, out, context()), naming).toThrow('pilot/runs/bbbb0001/agent.log still names the user someone, on line 1');
            }
            // the name as part of another word, or of an e-mail address, as the template's package.json has its author's
            write(join(original, 'pilot', 'runs', 'bbbb0001', 'agent.log'), 'someone.else@example.org, someones, no-someone-here\n');
            rmSync(out, { recursive: true, force: true });
            convertRound(original, out, context());
            expect(readFileSync(join(out, 'b', 'runs', 'aaaa0001', 'agent.log'), 'utf8')).toBe('drwxr-xr-x@  2 user  staff  64 spec\n-rw-r--r--   1 user  staff  9 a.ts\n{"output":"drwxr-xr-x@ 3 user  staff  96 reports\\ntotal 0\\n-rw-r--r-- 1 user  staff 1 b"}\n');
        });
    });

    it("refuses a run whose stream, parsed again, doesn't give the skill reads its result recorded", () => {
        write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('aaaa0001', { skillReads: [] })));

        expect(() => convertRound(original, out, context())).toThrow("run aaaa0001's stream, parsed again, doesn't give the skill reads its result.json recorded");
    });

    it("refuses a result.json of another run than the plan's, and the reviewer's verdicts on a run it doesn't convert", () => {
        write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('bbbb0001')));

        expect(() => convertRound(original, out, context())).toThrow("run aaaa0001's result.json is run bbbb0001's");
        write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('aaaa0001')));
        write(join(original, 'pilot', 'review', 'scores.json'), JSON.stringify({ aaaa0001: { structure: 'pass' }, cccc0001: { structure: 'fail', grouping: '' } }));
        expect(() => convertRound(dirname(join(original, 'x')), join(root, 'again'), context())).toThrow("the reviewer gave verdicts on runs without a result, which the conversion would lose: cccc0001's structure");
    });

    it("refuses a field of a result.json it doesn't know what to do with, and drops the one it knows is history", () => {
        write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('aaaa0001', { checksRescored: '2026-11-18T14:38:58.031Z', newField: 1 })));

        expect(() => convertRound(original, out, context())).toThrow("run aaaa0001's result.json has newField, which the conversion doesn't know what to do with");
    });

    it('refuses a link in the round, whose target the manifest would leave out', () => {
        symlinkSync(join(original, 'pilot', 'summary.json'), join(original, 'pilot', 'runs', 'aaaa0001', 'linked.json'));

        expect(() => convertRound(original, out, context())).toThrow(`${ join(original, 'pilot', 'runs', 'aaaa0001', 'linked.json') } is a link, which the conversion doesn't follow, and the manifest would leave out`);
    });

    it.each([
        [ 'the legacy model field', { model: 'claude' }, "run aaaa0001's result.json has the legacy model field, which nothing reads any more" ],
        [ 'URLs it couldn\'t reach', { unreachable: [ 'https://api.mathjs.org/v4/' ] }, "run aaaa0001's result.json names the URLs it couldn't reach, https://api.mathjs.org/v4/, where the results format names the APIs" ],
        [ 'a field the results format requires', { serverRequests: undefined }, "run aaaa0001's result.json has no serverRequests, which the results format requires" ],
    ])('refuses a result with %s', (_, overrides, problem) => {
        write(join(original, 'pilot', 'runs', 'aaaa0001', 'result.json'), JSON.stringify(originalResult('aaaa0001', overrides)));

        expect(() => convertRound(original, out, context())).toThrow(problem);
    });
});

describe('the cases the requests became', () => {

    const FIXTURE = join(import.meta.dirname, 'fixtures', 'specs');
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-requests-'));
        write(join(root, 'fixtures', 'reference-solutions', 'greet-a-visitor', 'src', 'greeting.ts'), readFileSync(join(FIXTURE, 'cases', 'greet-a-visitor', 'expected', 'src', 'greeting.ts'), 'utf8'));
        write(join(root, 'fixtures', 'reference-solutions', 'greet-a-visitor', 'spec', 'greeting.spec.ts'), readFileSync(join(FIXTURE, 'cases', 'greet-a-visitor', 'expected', 'spec', 'greeting.spec.ts'), 'utf8'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    const specs = Specs.read(FIXTURE, gitDirectoryDiff(run));
    const request = (overrides: Partial<Request> = {}): Request => ({ id: 'greet-a-visitor', kind: 'new feature', prompt: 'Greet each visitor by name, and add a test for it.', needs: [], apis: [ 'mathjs' ], ...overrides });

    it("lists each way a request isn't its case: its prompt, its fixture, its reference solution, its rules, or no case at all", () => {
        write(join(root, 'fixtures', 'reference-solutions', 'greet-a-visitor', 'src', 'greeting.ts'), 'another solution\n');
        const problems = casesAreRequests(specs, [ request({ prompt: 'Greet them.', fixture: 'greeter' }), request({ id: 'no-such-case' }) ], { root, hashOf });

        expect(problems).toEqual([
            "request greet-a-visitor's prompt isn't its case's prompt.md",
            "request greet-a-visitor's fixture isn't its case's project's fixture/",
            "request greet-a-visitor's reference solution isn't its case's expected/",
            "request greet-a-visitor exercises none of the checklist's items, and its case lists the rules descriptive-names, strict-equality",
            'request no-such-case has no case',
        ]);
    });
});

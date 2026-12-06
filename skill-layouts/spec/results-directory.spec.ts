import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ResultsDirectory } from '../src/results/results-directory.ts';
import { Conditions, Plan, type PlannedRun, Reviews, type RunRecord } from '../src/results/schemas.ts';
import { Summary } from '../src/results/summary.ts';
import { problemsIn, refused, validated } from '../src/schemas/problems.ts';
import { MemoryFilesystem } from './memory-filesystem.ts';
import { conditionsOf } from './recorded-results.ts';

const planned: PlannedRun = { id: 'aaaa0001', agent: 'kiro', case: '9-new-interface', repeat: 1, order: 1 };

const record: RunRecord = {
    id: planned.id, agent: planned.agent, case: planned.case, repeat: planned.repeat,
    outcome: 'correct', agentFailure: null, agentExitCode: 0, timedOut: false, durationMs: 1,
    tsc: { exitCode: 0 }, test: { exitCode: 0 }, testAttempts: 1, unreachable: [],
    trace: { agentVersion: 'kiro-cli 3.5.0', models: [ 'claude-sonnet-5.5' ], modelAnswered: true, modelUnreported: false, autoMode: null, completedToolCalls: 1, shellCommands: [], skillReads: [ { file: 'serenity-js-screenplay/SKILL.md', via: 'skill-tool' } ] },
    usage: { credits: 0.5, premiumRequests: null, nanoAiu: null, costUsd: null, tokens: null },
    loading: { verdict: 'pass', why: 'read every skill file the case needs', needed: [ 'serenity-js-screenplay/SKILL.md' ], read: [ 'serenity-js-screenplay/SKILL.md' ], missing: [] },
    verdicts: [ { rule: 'actor-names', by: 'patterns', verdict: 'pass', evidence: [] } ],
    environment: { agent: [ 'KIRO_API_KEY', 'PATH' ], checksSandboxed: true, serverRequests: { agent: 0, checks: 2 } },
    rescored: null,
};

const json = (value: unknown) => `${ JSON.stringify(value, null, 2) }\n`;

describe('ResultsDirectory', () => {

    const filesystem = () => new MemoryFilesystem();

    it('has no plan, conditions or reviews before they are saved', () => {
        const results = new ResultsDirectory('/out/b', filesystem());

        expect(results.plan()).toBeUndefined();
        expect(results.conditions()).toBeUndefined();
        expect(results.reviews()).toEqual({});
        expect(results.hasResult('aaaa0001')).toBe(false);
    });

    it('writes every file as JSON indented by two spaces, with a final newline, and reads it back', () => {
        const files = filesystem();
        const results = new ResultsDirectory('/out/b', files);
        const conditions = conditionsOf({ templateCommit: '1'.repeat(40), port: 4170 });

        results.savePlan([ planned ]);
        results.saveConditions(conditions);
        results.saveReviews({ aaaa0001: { structure: { verdict: 'pass', heldOut: true } } });
        results.saveResult(record);

        expect(files.files.get('/out/b/plan.json')).toBe(json([ planned ]));
        expect(files.files.get('/out/b/runs/aaaa0001/result.json')).toBe(json(record));
        expect(results.plan()).toEqual([ planned ]);
        expect(results.conditions()).toEqual(conditions);
        expect(results.reviews()).toEqual({ aaaa0001: { structure: { verdict: 'pass', heldOut: true } } });
        expect(results.result('aaaa0001')).toEqual(record);
    });

    it("writes the summary as JSON and as markdown, and knows where a template's lockfile and a run's files go", () => {
        const files = filesystem();
        const results = new ResultsDirectory('/out/b', files);
        const summary = Summary.of([ record ], {});

        results.saveSummary(summary);

        expect(files.files.get('/out/b/summary.json')).toBe(json(summary));
        expect(files.files.get('/out/b/summary.md')).toBe(summary.toMarkdown());
        expect(results.lockfile('serenity-js-mocha-template')).toBe('/out/b/lockfiles/serenity-js-mocha-template/package-lock.json');
        expect(results.run('aaaa0001')).toMatchObject({ directory: '/out/b/runs/aaaa0001', diff: '/out/b/runs/aaaa0001/diff.patch', reply: '/out/b/runs/aaaa0001/reply.md', stream: '/out/b/runs/aaaa0001/stream.jsonl' });
    });

    it("refuses a result.json of another run than its directory's, and a template's name that would lead out of the directory", () => {
        const files = filesystem();
        files.writeFile('/out/b/runs/aaaa0001/result.json', JSON.stringify({ ...record, id: 'bbbb0001' }));

        expect(() => new ResultsDirectory('/out/b', files).result('aaaa0001')).toThrow("/out/b/runs/aaaa0001/result.json is run bbbb0001's, not aaaa0001's");
        expect(() => new ResultsDirectory('/out/b', files).lockfile('..')).toThrow('a template is named "..", which would lead out of /out/b/lockfiles');
    });

    it("reads a run's diff and reply, and nothing where it has none", () => {
        const files = filesystem();
        files.writeFile('/out/b/runs/aaaa0001/diff.patch', '+ added');

        expect(new ResultsDirectory('/out/b', files).readRun('aaaa0001', 'diff')).toBe('+ added');
        expect(new ResultsDirectory('/out/b', files).readRun('aaaa0001', 'reply')).toBeUndefined();
    });

    it('refuses a file with a field that is wrong, missing, or one it does not take, naming each by its path and the file', () => {
        const files = filesystem();
        const { agentFailure: _, ...withoutAgentFailure } = record;
        files.writeFile('/out/b/runs/aaaa0001/result.json', JSON.stringify({ ...withoutAgentFailure, outcome: 'fine', trace: { ...record.trace, models: 'claude' }, verdicts: [ { ...record.verdicts[0], scoredBy: 'me' } ] }));
        files.writeFile('/out/b/plan.json', '{ not json');

        expect(() => new ResultsDirectory('/out/b', files).result('aaaa0001')).toThrow([
            '/out/b/runs/aaaa0001/result.json: outcome is "fine", not one of correct, incorrect, network-failure, agent-failure',
            '/out/b/runs/aaaa0001/result.json: agentFailure is missing',
            '/out/b/runs/aaaa0001/result.json: trace.models is "claude", not a list',
            "/out/b/runs/aaaa0001/result.json: verdicts[0].scoredBy isn't a field it takes: rule, by, verdict, evidence",
        ].join('\n'));
        expect(() => new ResultsDirectory('/out/b', files).plan()).toThrow("/out/b/plan.json isn't JSON");
    });

    it("refuses a checkout's absolute path, which would name whoever made the runs", () => {
        const conditions = conditionsOf({ templateCommit: '1'.repeat(40), port: 4170 });

        expect(problemsIn(Conditions, { ...conditions, packages: { ...conditions.packages, checkouts: [ { path: '/Users/someone/serenity-js', commit: '9'.repeat(40) } ] } }, 'conditions.json'))
            .toEqual([ 'conditions.json: packages.checkouts[0].path is "/Users/someone/serenity-js", not a path relative to the home directory' ]);
        expect(problemsIn(Conditions, { ...conditions, packages: { ...conditions.packages, checkouts: [ { path: 'Projects/../../etc', commit: '9'.repeat(40) } ] } }, 'conditions.json'))
            .toEqual([ 'conditions.json: packages.checkouts[0].path is "Projects/../../etc", not a path relative to the home directory' ]);
        for (const home of [ '', '.', './', '.\\', 'Projects/..', '\\etc', '\\\\server\\share', 'C:\\Users\\someone', 'C:/x', 'C:x' ]) {
            expect(problemsIn(Conditions, { ...conditions, packages: { ...conditions.packages, checkouts: [ { path: home, commit: '9'.repeat(40) } ] } }, 'conditions.json'))
                .toEqual([ `conditions.json: packages.checkouts[0].path is ${ JSON.stringify(home) }, not a path relative to the home directory` ]);
        }
    });

    it("says what the conditions' fields have to be", () => {
        const conditions = conditionsOf({ templateCommit: 'abc', port: 0 });

        expect(problemsIn(Conditions, { ...conditions, agents: { claude: { model: 'x', version: 'y' } } }, 'conditions.json')).toEqual([
            'conditions.json: templates["https://github.com/serenity-js/serenity-js-mocha-template"] is "abc", not a commit, as 40 hex digits',
            'conditions.json: apiServer.port is 0, not a port, 1 to 65535',
            "conditions.json: agents.claude isn't a field it takes: kiro, copilot",
        ]);
    });
});

describe('problemsIn', () => {

    const schema = z.strictObject({ name: z.string({ error: 'a string' }), runs: z.array(z.strictObject({ id: z.string({ error: 'a string' }) }), { error: 'a list' }) }, { error: 'an object' });

    it('lists every problem, each with its path in the file, and none for a value that passes', () => {
        expect(problemsIn(schema, { runs: [ { id: 1 }, { id: 'b', extra: true } ] }, 'f.json')).toEqual([
            'f.json: name is missing',
            'f.json: runs[0].id is 1, not a string',
            "f.json: runs[1].extra isn't a field it takes: id",
        ]);
        expect(problemsIn(schema, { name: 'n', runs: [] }, 'f.json')).toEqual([]);
    });

    it('says a field is missing whatever it would have had to be, an enum, a nullable value or a union', () => {
        const { verdict: _, ...withoutVerdict } = { verdict: 'pass', heldOut: true };
        const conditions = conditionsOf({ templateCommit: '1'.repeat(40), port: 4170 });
        const { kind: __, ...withoutKind } = conditions.packages;

        expect(problemsIn(Plan, [ { id: 'aaaa0001', case: 'c', repeat: 1, order: 1 } ], 'plan.json')).toEqual([ 'plan.json: [0].agent is missing' ]);
        expect(problemsIn(Reviews, { aaaa0001: { structure: withoutVerdict } }, 'reviews.json')).toEqual([ 'reviews.json: aaaa0001.structure.verdict is missing' ]);
        expect(problemsIn(Conditions, { ...conditions, specs: { cases: {} }, packages: withoutKind }, 'conditions.json')).toEqual([
            'conditions.json: packages.kind is missing',
            'conditions.json: specs.commit is missing',
        ]);
    });

    it("names a key that isn't one, and a key a path can't show with a dot, in brackets", () => {
        expect(problemsIn(Reviews, { '..': {}, '': { structure: { verdict: 'pass', heldOut: true } } }, 'reviews.json')).toEqual([
            'reviews.json: has the key "..", which isn\'t a name, without a slash, and not . or ..',
            'reviews.json: has the key "", which isn\'t a name, without a slash, and not . or ..',
        ]);
        expect(problemsIn(Conditions, { ...conditionsOf({ templateCommit: 'abc', port: 4170 }) }, 'conditions.json'))
            .toEqual([ 'conditions.json: templates["https://github.com/serenity-js/serenity-js-mocha-template"] is "abc", not a commit, as 40 hex digits' ]);
    });

    it("names the fields of a union's option, and a discriminator that isn't one", () => {
        const conditions = conditionsOf({ templateCommit: '1'.repeat(40), port: 4170 });

        expect(problemsIn(Conditions, { ...conditions, packages: { ...conditions.packages, extra: true } }, 'conditions.json'))
            .toEqual([ "conditions.json: packages.extra isn't a field it takes: kind, checkouts, tarballs" ]);
        expect(problemsIn(Conditions, { ...conditions, packages: { ...conditions.packages, kind: 'git' } }, 'conditions.json'))
            .toEqual([ 'conditions.json: packages.kind is "git", not one of checkouts, workspace, registry' ]);
    });

    it("says a refused field isn't allowed, and why, whatever its value, and lets a value without it pass", () => {
        const rule = z.strictObject({ id: z.string({ error: 'a string' }), fix: refused('a rule finds code, and changes none') }, { error: 'an object' });

        expect(problemsIn(rule, { id: 'a', fix: { template: 'x' } }, 'rule.yml')).toEqual([ "rule.yml: fix isn't allowed: a rule finds code, and changes none" ]);
        expect(problemsIn(rule, { id: 'a', fix: null }, 'rule.yml')).toEqual([ "rule.yml: fix isn't allowed: a rule finds code, and changes none" ]);
        expect(problemsIn(rule, { id: 'a' }, 'rule.yml')).toEqual([]);
    });

    it('names the file itself when the value is of the wrong kind, and returns the value when it passes', () => {
        expect(problemsIn(schema, [], 'f.json')).toEqual([ 'f.json: the file is [], not an object' ]);
        expect(validated(schema, { name: 'n', runs: [] }, 'f.json')).toEqual({ name: 'n', runs: [] });
    });
});

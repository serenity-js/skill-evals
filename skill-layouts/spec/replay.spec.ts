import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CaseProjects } from '../src/case-references.ts';
import { run, runBuffer } from '../src/child-processes.ts';
import { parseArguments, replayRounds } from '../src/cli.ts';
import type { ChangedFile, Check } from '../src/conventions.ts';
import { nodeFilesystem } from '../src/judging/filesystem.ts';
import { fileHashesIn, Replay, type ReplayDependencies, ReplayFiles, StartingProjects, type WorkingCopyRebuild } from '../src/replay.ts';
import type { Request } from '../src/requests.ts';
import type { PlannedRun } from '../src/review.ts';
import { gitDirectoryDiff } from '../src/rules.ts';
import { loadConfig, pointAtLocalApi } from '../src/runs.ts';
import { Specs } from '../src/specs.ts';
import { WorkingCopyPaths } from '../src/working-copy-paths.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'specs');

const git = (directory: string, ...args: string[]) =>
    execFileSync('git', [ '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args ], { cwd: directory, encoding: 'utf8', stdio: 'pipe' }).trim();

const request: Request = { id: 'greet-a-visitor', kind: 'new feature', prompt: 'Greet each visitor by name.', needs: [ 'tests' ], fixture: 'greeter', apis: [ 'mathjs' ] };
const manifest = { name: 'greeter', scripts: { test: 'cross-env BASE_API_URL=https://api.example.com mocha' } };
const runs: PlannedRun[] = [
    { id: 'aaaa0001', agent: 'kiro', layout: 'b', request: request.id, repeat: 1 },
    { id: 'aaaa0002', agent: 'kiro', layout: 'b', request: request.id, repeat: 2 },
    { id: 'aaaa0003', agent: 'copilot', layout: 'b', request: request.id, repeat: 1 },
];

/** A line strict-equality fails, and const-over-let has nothing to say about */
const LOOSE = "export function isAda(name: string) { return name == 'Ada'; }\n";

/** A file the run added, every line of it */
const added = (path: string, content: string): ChangedFile =>
    ({ path, content, addedLines: new Set(content.split('\n').map((_, index) => index + 1)) });

describe('the migration check', () => {

    let root: string;
    let specsDirectory: string;
    let template: string;
    let fixtures: string;
    let round: string;
    let work: string;
    let commit: string;

    const filesystem = nodeFilesystem();
    const specs = () => Specs.read(specsDirectory, gitDirectoryDiff(run));
    const startingProjects = () => new StartingProjects({ commands: { run, runBuffer }, template, commit, fixtures, cases: new CaseProjects({ filesystem, paths: new WorkingCopyPaths(filesystem) }), pointAtLocalApi, filesystem });
    // a run without a diff.patch or a stream.jsonl is given them as null
    const writeRun = (id: string, { checks = [], skillReads = [], diff = 'a diff', stream = 'a stream' }: { checks?: Check[], skillReads?: string[], diff?: string | null, stream?: string | null } = {}) => {
        const directory = join(round, 'runs', id);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, 'result.json'), JSON.stringify({
            id, outcome: 'correct', checks, skillReads: skillReads.map(file => ({ file, via: 'read' })),
            tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, durationMs: 1, timedOut: false, modelUnreported: false, testAttempts: 1,
        }));
        if (diff !== null) {
            writeFileSync(join(directory, 'diff.patch'), diff);
        }
        if (stream !== null) {
            writeFileSync(join(directory, 'stream.jsonl'), stream);
        }
    };
    const replayWith = (overrides: Partial<ReplayDependencies> = {}) => new Replay({
        specs: specs(),
        requests: new Map([ [ request.id, request ] ]),
        startingProjects: startingProjects(),
        fileHashes: fileHashesIn,
        workingCopy: () => ({ copy: { files: [ added('src/greeting.ts', LOOSE) ], project: { before: [], after: [] } } }),
        conventions: () => [],
        patternItems: [ { id: 'strict-equality', judge: false }, { id: 'const-over-let', judge: false }, { id: 'descriptive-names', judge: true } ],
        skillReadsOf: () => [],
        today: { directories: { VISITORS_DIR: 'visitors' }, ignored: [ 'reports/', 'visitors/' ] },
        port: 4170,
        work,
        filesystem,
        log: () => undefined,
        ...overrides,
    });

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-replay-'));
        work = join(root, 'work');

        // the template, as a repository, with a test script that calls a public API
        template = join(root, 'template');
        mkdirSync(join(template, 'src'), { recursive: true });
        writeFileSync(join(template, 'package.json'), `${ JSON.stringify(manifest, null, 2) }\n`);
        writeFileSync(join(template, 'src', 'visitors.ts'), 'export const visitors = [];\n');
        git(template, 'init', '--quiet');
        git(template, 'add', '--all');
        git(template, 'commit', '--quiet', '--message', 'the template');
        commit = git(template, 'rev-parse', 'HEAD');

        // the specs, whose project starts from that template, and replaces the public API's URL as pointAtLocalApi does
        specsDirectory = join(root, 'specs');
        cpSync(FIXTURE, specsDirectory, { recursive: true });
        const projectJson = join(specsDirectory, 'projects', 'greeter', 'project.json');
        writeFileSync(projectJson, readFileSync(projectJson, 'utf8')
            .replace('0123456789abcdef0123456789abcdef01234567', commit)
            .replace('"text": "https://api.example.com", "with": "{{mathjs}}"', '"text": "BASE_API_URL=https://api.example.com", "with": "BASE_API_URL={{mathjs}}"'));

        // the request's fixture, as fixtures/ has it: the same as the project's
        fixtures = join(root, 'fixtures');
        cpSync(join(FIXTURE, 'projects', 'greeter', 'fixture'), join(fixtures, 'greeter'), { recursive: true });

        round = join(root, 'rounds', 'focus', 'pilot');
        mkdirSync(round, { recursive: true });
        writeFileSync(join(round, 'mapping.json'), JSON.stringify(runs));
        writeFileSync(join(round, 'conditions.json'), JSON.stringify({ shared: { template: { commit } }, agents: {} }));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    describe("compares each case's starting project with its request's", () => {

        it('and finds them the same when the specs describe the project the harness builds today', () => {
            const report = replayWith().run([]);

            expect(report.projects.map(project => project.toJSON())).toEqual([ { case: 'greet-a-visitor', differences: [] } ]);
            expect(report.passes()).toBe(true);
        });

        it("builds the request's project from config.json's commit, its fixture and the local API server's URL, and the case's from the project's commit, fixture/ and replacements", () => {
            const projects = startingProjects();
            const specsRead = specs();

            projects.ofRequest(join(root, 'request'), request, { mathjs: 'http://127.0.0.1:4170/v4/', frankfurter: 'http://127.0.0.1:4170/v1' });
            projects.ofCase(join(root, 'case'), specsRead.projects.get('greeter')!, { mathjs: 'http://127.0.0.1:4170/v4/', frankfurter: 'http://127.0.0.1:4170/v1' });

            for (const side of [ 'request', 'case' ]) {
                expect(JSON.parse(readFileSync(join(root, side, 'package.json'), 'utf8')).scripts.test, side).toBe('cross-env BASE_API_URL=http://127.0.0.1:4170/v4/ mocha');
                expect(readFileSync(join(root, side, 'src', 'visitors.ts'), 'utf8'), side).toBe(readFileSync(join(FIXTURE, 'projects', 'greeter', 'fixture', 'src', 'visitors.ts'), 'utf8'));
            }
        });

        it('names each file that differs, and each that only one of them has', () => {
            writeFileSync(join(fixtures, 'greeter', 'src', 'visitors.ts'), 'export const visitors = [ \'Ada\' ];\n');
            writeFileSync(join(fixtures, 'greeter', 'src', 'only-today.ts'), '');
            mkdirSync(join(specsDirectory, 'projects', 'greeter', 'fixture', 'spec'), { recursive: true });
            writeFileSync(join(specsDirectory, 'projects', 'greeter', 'fixture', 'spec', 'only-in-the-specs.ts'), '');

            const report = replayWith().run([]);

            expect(report.projects[0].differences).toEqual([
                "src/only-today.ts is only in the request's project",
                "spec/only-in-the-specs.ts is only in the case's project",
                'src/visitors.ts differs',
            ]);
            expect(report.passes()).toBe(false);
        });

        it("names the project's directories and ignored paths, where they aren't the ones the harness uses today", () => {
            const report = replayWith({ today: { directories: { JOBS_DIR: 'jobs', RESULTS_DIR: 'job-results' }, ignored: [ 'reports/', 'target/', 'jobs/', 'job-results/' ] } }).run([]);

            expect(report.projects[0].differences).toEqual([
                'projects/greeter/project.json: directories are {"VISITORS_DIR":"visitors"}, not today\'s {"JOBS_DIR":"jobs","RESULTS_DIR":"job-results"}',
                "projects/greeter/project.json: ignored and directories leave out reports/, visitors/ from a run's diff, not today's job-results/, jobs/, reports/, target/",
            ]);
        });

        it('says why a project that can\'t be built is different', () => {
            const report = replayWith({ startingProjects: { ofRequest: () => undefined, ofCase: () => {
                throw new Error('no such commit');
            } } }).run([]);

            expect(report.projects[0].differences).toEqual([ "its projects can't be built: no such commit" ]);
        });

        it('lists the requests without a case, and the cases without a request', () => {
            const report = replayWith({ requests: new Map([ [ '1-other', { ...request, id: '1-other' } ] ]) }).run([]);

            expect(report.unmatched).toEqual([ 'request 1-other has no case', 'case greet-a-visitor has no request' ]);
            expect(report.passes()).toBe(false);
        });
    });

    describe('requires the specs to cover the pattern items', () => {

        it('passes when every pattern item is a pattern rule, and the judge-scored ones are judge rules', () => {
            expect(replayWith().run([]).coverage).toEqual([]);
        });

        it('fails, naming a pattern item the specs have no rule for', () => {
            const report = replayWith({ patternItems: [ { id: 'awaiting', judge: false } ] }).run([]);

            expect(report.coverage).toEqual([ "awaiting is scored by conventions.ts's patterns, but the specs have no rule for it" ]);
            expect(report.passes()).toBe(false);
            expect(report.toMarkdown()).toContain("- awaiting is scored by conventions.ts's patterns, but the specs have no rule for it");
        });

        it('fails, naming a pattern item the specs turned into a judge rule', () => {
            const report = replayWith({ patternItems: [ { id: 'descriptive-names', judge: false } ] }).run([]);

            expect(report.coverage).toEqual([ "descriptive-names is scored by conventions.ts's patterns, but the specs make it a judge rule, so its verdicts aren't compared" ]);
            expect(report.passes()).toBe(false);
        });

        it('fails when a rule the judge is meant to score is a pattern rule in the specs', () => {
            const report = replayWith({ patternItems: [ { id: 'strict-equality', judge: true } ] }).run([]);

            expect(report.coverage).toEqual([ "strict-equality is a pattern rule in the specs, but the migration scores it with the judge, so there's no pattern verdict to compare" ]);
            expect(report.passes()).toBe(false);
        });
    });

    describe("compares each recorded run's pattern verdicts", () => {

        it("on the same working copy and added lines, for every pattern rule of the specs, as conventions.ts's checklist item of the same name", () => {
            writeRun('aaaa0001', { checks: [ { item: 'strict-equality' as never, verdict: 'fail', evidence: [] } ] });
            const given: Array<{ directory: string, commit: string, fixture: string | undefined, diff: string }> = [];

            const report = replayWith({
                workingCopy: (directory, project, diff): WorkingCopyRebuild => {
                    given.push({ directory, ...project, diff });
                    return { copy: { files: [ added('src/greeting.ts', LOOSE) ], project: { before: [], after: [] } } };
                },
                conventions: () => [ { item: 'strict-equality' as never, verdict: 'fail', evidence: [ "src/greeting.ts:1: name == 'Ada'" ] } ],
            }).run([ round ]);

            expect(given).toEqual([ { directory: join(work, 'replay', 'runs', 'focus', 'aaaa0001'), commit, fixture: 'greeter', diff: 'a diff' } ]);
            expect(report.runs.map(each => each.toJSON())).toEqual([ {
                round: 'focus', run: 'aaaa0001', request: request.id, agent: 'kiro', rules: 2, differences: [], earlier: [],
                skillReads: { recorded: [], reparsed: [], match: true },
            } ]);
            expect(report.passes()).toBe(true);
        });

        it('lists each rule whose verdicts differ, with the evidence of each', () => {
            writeRun('aaaa0001');

            const report = replayWith({ conventions: () => [ { item: 'strict-equality' as never, verdict: 'pass', evidence: [ 'src/greeting.ts:1: a' ] } ] }).run([ round ]);

            expect(report.runs[0].differences).toEqual([ {
                rule: 'strict-equality',
                conventions: 'pass',
                specs: 'fail',
                evidence: { conventions: [ 'src/greeting.ts:1: a' ], specs: [ "src/greeting.ts:1: name == 'Ada'" ] },
            } ]);
            expect(report.passes()).toBe(false);
            expect(report.toMarkdown()).toContain("- aaaa0001, strict-equality: conventions.ts says pass, from src/greeting.ts:1: a; the specs say fail, from src/greeting.ts:1: name == 'Ada'");
        });

        it("counts a rule conventions.ts doesn't score as n/a there", () => {
            writeRun('aaaa0001');

            const report = replayWith().run([ round ]);

            expect(report.runs[0].differences.map(difference => [ difference.rule, difference.conventions, difference.specs ])).toEqual([ [ 'strict-equality', 'n/a', 'fail' ] ]);
        });

        it("lists the runs whose diff doesn't apply, with why, and doesn't count them against the check", () => {
            writeRun('aaaa0001');

            const report = replayWith({
                workingCopy: () => ({ diffDidNotApply: 'patch failed: src/visitors.ts:2' }),
                conventions: () => [ { item: 'strict-equality' as never, verdict: 'fail', evidence: [] } ],
            }).run([ round ]);

            expect(report.runs[0].isComparable()).toBe(false);
            expect(report.runs[0].incomparable).toBe('patch failed: src/visitors.ts:2');
            expect(report.passes()).toBe(true);
            expect(report.toMarkdown()).toContain(`- aaaa0001 (${ request.id }): patch failed: src/visitors.ts:2`);
        });

        it("stops the check when a run's working copy can't be built for any other reason, rather than reporting it as incomparable", () => {
            writeRun('aaaa0001');

            expect(() => replayWith({
                workingCopy: () => {
                    throw new Error("fatal: not a valid object name: 'deadbeef'");
                },
            }).run([ round ])).toThrow("run aaaa0001, in focus: its working copy couldn't be built: fatal: not a valid object name: 'deadbeef'");
        });

        it("removes the scratch directory of a run whose working copy couldn't be built", () => {
            writeRun('aaaa0001');

            expect(() => replayWith({
                workingCopy: (directory: string) => {
                    mkdirSync(directory, { recursive: true });
                    writeFileSync(join(directory, 'half-built.ts'), '');
                    throw new Error('no such fixture');
                },
            }).run([ round ])).toThrow('no such fixture');
            expect(existsSync(join(work, 'replay', 'runs', 'focus', 'aaaa0001'))).toBe(false);
        });

        it('lists apart the verdicts the run recorded that conventions.ts no longer gives, which came before the migration', () => {
            writeRun('aaaa0001', { checks: [ { item: 'strict-equality' as never, verdict: 'pass', evidence: [] } ] });

            const report = replayWith({ conventions: () => [ { item: 'strict-equality' as never, verdict: 'fail', evidence: [] } ] }).run([ round ]);

            expect(report.runs[0].earlier).toEqual([ { rule: 'strict-equality', recorded: 'pass', today: 'fail' } ]);
            expect(report.passes()).toBe(true);
            expect(report.toMarkdown()).toContain('- aaaa0001, strict-equality: recorded pass, today fail');
        });

        it('replays only the runs with a result, and removes their working copies', () => {
            writeRun('aaaa0002');

            const report = replayWith().run([ round ]);

            expect(report.runs.map(each => each.id)).toEqual([ 'aaaa0002' ]);
            expect(existsSync(join(work, 'replay', 'runs', 'focus', 'aaaa0002'))).toBe(false);
        });

        it("refuses a run whose id isn't a name of its own, before it builds or deletes a scratch directory for it", () => {
            writeFileSync(join(round, 'mapping.json'), JSON.stringify([ { id: '../../escape', agent: 'kiro', layout: 'b', request: request.id, repeat: 1 } ]));

            expect(() => replayWith().run([ round ])).toThrow('[0].id is "../../escape", not a name of its own, without a path separator');
            expect(existsSync(join(work, 'replay', 'runs', 'focus'))).toBe(false);
        });

        it("stops the check when a reviewed run's diff.patch is gone, rather than reporting it as incomparable", () => {
            writeRun('aaaa0001', { diff: null });

            expect(() => replayWith().run([ round ]))
                .toThrow('run aaaa0001, in focus: it has a result.json, but no diff.patch, so its verdicts were never compared');
        });

        it("stops the check when a run is of a request requests.json doesn't have", () => {
            writeRun('aaaa0001');

            expect(() => replayWith({ requests: new Map() }).run([ round ]))
                .toThrow(`run aaaa0001, in focus: requests.json has no ${ request.id }, so its verdicts were never compared`);
        });

        it('stops the check when a round has no runs to replay at all', () => {
            expect(() => replayWith().run([ round ])).toThrow('no run of focus has a result.json, so the round was never compared');
            writeFileSync(join(round, 'mapping.json'), '[]');
            expect(() => replayWith().run([ round ])).toThrow("focus's mapping.json plans no runs");
        });

        it('refuses two rounds of the same name, which would share a scratch directory and one section of the report', () => {
            writeRun('aaaa0001');
            const other = join(root, 'elsewhere', 'focus', 'pilot');
            mkdirSync(other, { recursive: true });
            cpSync(round, other, { recursive: true });

            expect(() => replayWith().run([ round, other ])).toThrow('two rounds are named focus: give each round\'s results a directory of its own name');
        });
    });

    describe("compares each run's skill reads with its stream's, parsed again", () => {

        it("with the run's agent, as <skill>/<file>, each once, in order", () => {
            writeRun('aaaa0003', { skillReads: [ 'greetings/SKILL.md', 'greetings/references/names.md', 'greetings/SKILL.md' ], stream: 'copilot stream' });
            const given: string[] = [];

            const report = replayWith({ skillReadsOf: (agent, stream, timedOut) => {
                given.push(`${ agent } ${ stream } ${ timedOut }`);
                return [ 'greetings/references/names.md', 'greetings/SKILL.md' ];
            } }).run([ round ]);

            expect(given).toEqual([ 'copilot copilot stream false' ]);
            expect(report.runs[0].skillReadsMatch()).toBe(true);
        });

        it('lists a run whose reads differ', () => {
            writeRun('aaaa0001', { skillReads: [ 'greetings/SKILL.md' ] });

            const report = replayWith({ conventions: () => [ { item: 'strict-equality' as never, verdict: 'fail', evidence: [] } ] }).run([ round ]);

            expect(report.runs[0].skillReadsMatch()).toBe(false);
            expect(report.passes()).toBe(false);
            expect(report.toMarkdown()).toContain('- aaaa0001, skill reads: recorded greetings/SKILL.md; reparsed none');
        });

        it('says which runs have no stream, and still compares their verdicts', () => {
            writeRun('aaaa0001', { stream: null });

            const report = replayWith({ conventions: () => [ { item: 'strict-equality' as never, verdict: 'fail', evidence: [] } ] }).run([ round ]);

            expect(report.runs[0].noStream).toBe('it has no stream.jsonl');
            expect(report.runs[0].rules).toBe(2);
            expect(report.passes()).toBe(true);
        });
    });

    it('stops the check, rather than reporting a run as incomparable, when the round names a template commit the clone doesn\'t have', () => {
        // a request requests.json has, so the run is replayed rather than listed as having none
        writeFileSync(join(round, 'mapping.json'), JSON.stringify([ { id: 'aaaa0001', agent: 'kiro', layout: 'b', request: '8-control', repeat: 1 } ]));
        writeFileSync(join(round, 'conditions.json'), JSON.stringify({ shared: { template: { commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' } }, agents: {} }));
        writeRun('aaaa0001', { diff: 'a diff that never gets applied', stream: null });

        expect(() => replayRounds(
            { rounds: [ round ], specs: specsDirectory, template, out: join(root, 'out'), work },
            { config: { ...loadConfig(), template: { commit } }, logged: () => undefined },
        )).toThrow(/run aaaa0001, in focus: its working copy couldn't be built: /);
    });

    it("lists a run whose saved diff git apply rejects as incomparable, with git's reason", () => {
        writeFileSync(join(round, 'mapping.json'), JSON.stringify([ { id: 'aaaa0001', agent: 'kiro', layout: 'b', request: '8-control', repeat: 1 } ]));
        writeRun('aaaa0001', { stream: null, diff: [
            'diff --git a/src/missing.ts b/src/missing.ts',
            '--- a/src/missing.ts',
            '+++ b/src/missing.ts',
            '@@ -1 +1 @@',
            '-the old line',
            '+the new line',
            '',
        ].join('\n') });
        const out = join(root, 'out');

        // the made-up specs cover two of the checklist's pattern items, so the check fails on its coverage either way
        expect(() => replayRounds(
            { rounds: [ round ], specs: specsDirectory, template, out, work },
            { config: { ...loadConfig(), template: { commit } }, logged: () => undefined },
        )).toThrow(/the migration check fails/);

        const report = JSON.parse(readFileSync(join(out, 'replay', 'replay.json'), 'utf8')) as { runs: Array<{ incomparable?: string }> };
        expect(report.runs[0].incomparable).toMatch(/^its diff doesn't apply to the template at /);
        expect(report.runs[0].incomparable).toContain('src/missing.ts');
    });

    it('writes its report, with a table per round, in <out>/replay', () => {        writeRun('aaaa0001');
        const report = replayWith().run([ round ]);
        const files = new ReplayFiles(join(root, 'out'), filesystem);

        files.save(report);

        expect(JSON.parse(readFileSync(files.json, 'utf8'))).toMatchObject({ passes: false, unmatched: [] });
        expect(readFileSync(files.markdown, 'utf8')).toContain([
            '## focus',
            '',
            '| Run | Request | Pattern verdicts | Skill reads |',
            '|---|---|---|---|',
            `| aaaa0001 | ${ request.id } | 1 of 2 rules differ | same |`,
        ].join('\n'));
        expect(report.summary()).toBe('fails: 1 starting project of 1 match, 0 runs of 1 comparable get the same pattern verdicts, 1 of 1 streams read the same skill files');
    });
});

describe('--replay', () => {

    it('takes the recorded rounds, the specs, the template and where its report goes', () => {
        expect(parseArguments([ '--replay', '--rounds', 'one/pilot,two/pilot', '--specs', 'specs', '--template', 'template', '--out', 'out' ], '/work'))
            .toMatchObject({ replayOnly: true, rounds: [ '/work/one/pilot', '/work/two/pilot' ], specs: '/work/specs', template: '/work/template', out: '/work/out' });
    });

    it('needs the rounds, the specs and the template', () => {
        expect(() => parseArguments([ '--replay', '--specs', 'specs', '--template', 't', '--out', 'out' ], '/work')).toThrow('--replay takes --rounds <dir>,<dir>');
        expect(() => parseArguments([ '--replay', '--rounds', 'one', '--template', 't', '--out', 'out' ], '/work')).toThrow('--replay takes --rounds <dir>,<dir>');
        // without it the template would be guessed from the current directory, and every run would fail to rebuild
        expect(() => parseArguments([ '--replay', '--rounds', 'one', '--specs', 'specs', '--out', 'out' ], '/work')).toThrow('--replay takes --rounds <dir>,<dir>');
    });

    it("doesn't combine with another action, or an agent", () => {
        for (const other of [ '--calibrate', '--validate', '--pilot', '--check-references' ]) {
            expect(() => parseArguments([ '--replay', other, '--rounds', 'one', '--specs', 'specs', '--template', 't', '--out', 'out' ], '/work'), other).toThrow(/usage/);
        }
        expect(() => parseArguments([ '--replay', '--agent', 'kiro', '--rounds', 'one', '--specs', 'specs', '--template', 't', '--out', 'out' ], '/work')).toThrow(/usage/);
    });

    it("refuses a round that isn't one, and specs that aren't valid, before it builds anything", () => {
        const root = mkdtempSync(join(tmpdir(), 'skill-layouts-replay-'));
        try {
            cpSync(FIXTURE, join(root, 'specs'), { recursive: true });
            rmSync(join(root, 'specs', 'cases', 'greet-a-visitor', 'prompt.md'));
            mkdirSync(join(root, 'round'));
            const args = { rounds: [ join(root, 'round') ], specs: join(root, 'specs'), template: join(root, 'template'), out: join(root, 'out'), work: join(root, 'work') };

            expect(() => replayRounds(args)).toThrow(`${ join(root, 'round') } isn't a round's results: it has no mapping.json`);
            writeFileSync(join(root, 'round', 'mapping.json'), '[]');
            expect(() => replayRounds(args)).toThrow(`${ join(root, 'specs') } has 1 problem:\n  cases/greet-a-visitor/prompt.md is missing`);
            expect(existsSync(join(root, 'out'))).toBe(false);
        }
        finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('fileHashesIn', () => {

    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-hashes-'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("includes symbolic links by their target, so two trees that differ only in a link's target differ", () => {
        writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
        symlinkSync('../one', join(root, 'link'));
        const one = fileHashesIn(root);

        rmSync(join(root, 'link'));
        symlinkSync('../another', join(root, 'link'));
        const other = fileHashesIn(root);

        expect(one.get('link')).toBe('link:../one');
        expect(other.get('link')).toBe('link:../another');
        expect(one.get('a.ts')).toBe(other.get('a.ts'));
    });

    it("tells a file that's executable from the same file that isn't", () => {
        writeFileSync(join(root, 'run.sh'), '#!/bin/sh\necho hi\n');
        const plain = fileHashesIn(root);

        chmodSync(join(root, 'run.sh'), 0o755);
        const executable = fileHashesIn(root);

        expect(plain.get('run.sh')).not.toBe(executable.get('run.sh'));
        expect(executable.get('run.sh')).toMatch(/^755:/);
    });

    it("doesn't follow a linked directory, so it can't read or loop outside the tree", () => {
        const outside = mkdtempSync(join(tmpdir(), 'skill-layouts-outside-'));
        try {
            writeFileSync(join(outside, 'secret.ts'), 'secret\n');
            symlinkSync(outside, join(root, 'escape'));

            const hashes = fileHashesIn(root);

            expect([ ...hashes.keys() ]).toEqual([ 'escape' ]);
            expect(hashes.get('escape')).toBe(`link:${ outside }`);
        }
        finally {
            rmSync(outside, { recursive: true, force: true });
        }
    });
});

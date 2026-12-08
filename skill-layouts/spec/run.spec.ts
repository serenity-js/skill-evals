import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { StartAgent } from '../src/agent-runs.ts';
import { NOT_INSTALLED } from '../src/agents/index.ts';
import { type RunArguments, runCases, type RunCasesDependencies } from '../src/commands/run.ts';
import type { Config } from '../src/config.ts';
import { nodeFilesystem } from '../src/filesystem.ts';
import type { Randomness } from '../src/plan.ts';
import { ResultsDirectory } from '../src/results/results-directory.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'specs');
const template = { name: 'greeter', scripts: { test: 'cross-env GREETINGS_API=https://api.example.com mocha' } };
const config: Config = { models: { kiro: 'claude-sonnet-5.5', copilot: 'auto' }, apiServer: { port: 4170 }, runTimeoutMinutes: 30, testTimeoutMinutes: 10 };

/** Randomness that gives the IDs it's given, in turn, and shuffles by reversing */
const scripted = (ids: string[]): Randomness => {
    let next = 0;
    return { id: () => ids[next++], shuffled: items => [ ...items ].reverse() };
};

describe('the run command', () => {

    let root: string;
    let specs: string;
    let args: RunArguments;
    let prepared: Array<{ template: { directory: string, commit: string }, lockfile: string }>;
    let started: Array<{ command: string, cwd: string, env: NodeJS.ProcessEnv }>;
    let serverLogs: string[];
    let checks: string[];

    const agent: StartAgent = async (command, _args, { cwd, env, stdout, stderr }) => {
        started.push({ command, cwd, env });
        writeFileSync(stdout, '{"type":"runStarted"}\n');
        writeFileSync(stderr, '');
        return { exitCode: 0, durationMs: 1, timedOut: false };
    };

    const dependencies = (overrides: Partial<RunCasesDependencies> = {}): RunCasesDependencies => ({
        config,
        host: { PATH: '/usr/bin:/bin', HOME: '/home/user', KIRO_API_KEY: 'kiro-key', COPILOT_GITHUB_TOKEN: 'github_pat_1' },
        userHome: join(root, 'user-home'),
        prepare: (from, lockfile) => {
            checks.push('prepare');
            prepared.push({ template: from, lockfile });
            const project = join(root, 'prepared');
            mkdirSync(join(project, 'node_modules'), { recursive: true });
            writeFileSync(join(project, 'package.json'), `${ JSON.stringify(template, null, 2) }\n`);
            return project;
        },
        withServer: (log, use) => (serverLogs.push(log), use({ urls: { mathjs: 'http://127.0.0.1:4170/v4/', frankfurter: 'http://127.0.0.1:4170/v1' } })),
        startAgent: agent,
        versionOf: agent => `${ agent } 1.0.0`,
        checkPort: async () => {
            checks.push('port');
        },
        randomness: scripted([ 'aaaa0001', 'aaaa0002', 'aaaa0003', 'aaaa0004' ]),
        filesystem: nodeFilesystem(),
        log: () => undefined,
        ...overrides,
    });

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-run-'));
        specs = join(root, 'specs');
        cpSync(FIXTURE, specs, { recursive: true });
        mkdirSync(join(root, 'user-home'));
        args = { specs, serenityJs: join(root, 'serenity-js'), out: join(root, 'out'), template: join(root, 'template'), work: join(root, 'work'), agents: [ 'kiro', 'copilot' ], repeats: 2, cases: undefined };
        prepared = [];
        started = [];
        serverLogs = [];
        checks = [];
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('runs every case by every agent it is given, as many times as it is repeated, in the order of the plan it saves', async () => {
        await runCases(args, dependencies());

        const plan = new ResultsDirectory(args.out, nodeFilesystem()).plan()!;
        expect(plan.map(({ case: name, agent, repeat, order }) => `${ order } ${ name } ${ agent } ${ repeat }`)).toEqual([
            '1 greet-a-visitor copilot 2', '2 greet-a-visitor copilot 1', '3 greet-a-visitor kiro 2', '4 greet-a-visitor kiro 1',
        ]);
        expect(serverLogs).toEqual([ join(args.out, 'server.jsonl') ]);
        expect(started.map(({ command, cwd }) => `${ command } ${ cwd.split('/').at(-1) }`)).toEqual([
            'copilot aaaa0001', 'copilot aaaa0002', 'kiro-cli aaaa0003', 'kiro-cli aaaa0004',
        ]);
        expect(plan.every(({ id }) => existsSync(new ResultsDirectory(args.out, nodeFilesystem()).run(id).stream))).toBe(true);
    });

    it("gives every agent the directories its project's project.json names, each in the run's working copy", async () => {
        await runCases(args, dependencies());

        expect(started.length).toBe(4);
        for (const { cwd, env } of started) {
            expect(env.VISITORS_DIR).toBe(join(cwd, 'visitors'));
        }
    });

    it("prepares the project once, from the template at the projects' commit, with its lockfile in the results", async () => {
        await runCases(args, dependencies());

        expect(prepared).toEqual([ {
            template: { directory: args.template, commit: '0123456789abcdef0123456789abcdef01234567' },
            lockfile: join(args.out, 'lockfiles', 'greeter-template', 'package-lock.json'),
        } ]);
    });

    it('runs only the cases and agents it is given, and refuses a case the specs directory does not have, before it prepares anything', async () => {
        await runCases({ ...args, agents: [ 'kiro' ], repeats: 1, cases: [ 'greet-a-visitor' ] }, dependencies());

        expect(started.map(({ command }) => command)).toEqual([ 'kiro-cli' ]);

        prepared = [];
        await expect(runCases({ ...args, out: join(root, 'other'), cases: [ 'greet-a-guest' ] }, dependencies()))
            .rejects.toThrow('the specs directory has no case greet-a-guest: it has greet-a-visitor');
        expect(prepared).toEqual([]);
    });

    it("refuses to start without an agent's credential, before it prepares anything or saves a plan", async () => {
        await expect(runCases(args, dependencies({ host: { PATH: '/usr/bin:/bin', COPILOT_GITHUB_TOKEN: 'github_pat_1' } })))
            .rejects.toThrow(/^nothing run: .*KIRO_API_KEY/);
        expect(prepared).toEqual([]);
        expect(existsSync(join(args.out, 'plan.json'))).toBe(false);
    });

    it("refuses to start an agent that isn't installed, and checks the local API server's port is free, before it prepares anything", async () => {
        await expect(runCases(args, dependencies({ versionOf: agent => agent === 'copilot' ? NOT_INSTALLED : '1.0.0' })))
            .rejects.toThrow('nothing run: copilot, the CLI of copilot, isn\'t installed, or doesn\'t start');
        expect(prepared).toEqual([]);

        await runCases(args, dependencies());
        expect(checks).toEqual([ 'port', 'prepare' ]);
    });

    it("goes on to the next run when one can't be run, and says which couldn't, once they've all been tried", async () => {
        let attempt = 0;
        const flaky: StartAgent = async (command, startArgs, options) => {
            if (attempt++ === 1) {
                throw new Error('spawn copilot ENOENT');
            }
            return agent(command, startArgs, options);
        };

        await expect(runCases(args, dependencies({ startAgent: flaky }))).rejects.toThrow('1 of 4 runs couldn\'t be run: aaaa0002 (spawn copilot ENOENT)');
        expect(started.length).toBe(3);
    });

    it('refuses every run after one whose agent changed the project the runs copy, and names them', async () => {
        let first = true;
        const tampering: StartAgent = async (command, startArgs, options) => {
            if (first) {
                first = false;
                writeFileSync(join(root, 'prepared', 'planted.ts'), 'export {};\n');
            }
            return agent(command, startArgs, options);
        };

        await expect(runCases(args, dependencies({ startAgent: tampering }))).rejects.toThrow(/^3 of 4 runs couldn't be run: aaaa0002 \(the prepared project, in .*, isn't as it was prepared: an earlier run's agent may have changed it\)/);
        expect(started.length).toBe(1);
    });

    it("says what a command a run couldn't run said went wrong, rather than the command", async () => {
        const failing: StartAgent = async () => {
            throw Object.assign(new Error('Command failed: git -c core.quotePath=false add --all'), { stderr: 'warning: something\nfatal: adding files failed\n' });
        };

        await expect(runCases({ ...args, agents: [ 'kiro' ], repeats: 1 }, dependencies({ startAgent: failing }))).rejects.toThrow('1 of 1 run couldn\'t be run: aaaa0001 (fatal: adding files failed)');
    });

    it('refuses results that already have a plan, rather than mix the runs of two evaluations', async () => {
        mkdirSync(args.out, { recursive: true });
        writeFileSync(join(args.out, 'plan.json'), '[]\n');

        await expect(runCases(args, dependencies())).rejects.toThrow(`${ args.out } has runs already: give another --out, or none, for a new one in target/`);
        expect(prepared).toEqual([]);
        expect(readFileSync(join(args.out, 'plan.json'), 'utf8')).toBe('[]\n');
    });

    it("refuses specs that aren't valid, with every problem, before it prepares anything", async () => {
        rmSync(join(specs, 'cases', 'greet-a-visitor', 'prompt.md'));

        await expect(runCases(args, dependencies())).rejects.toThrow(`${ specs } has 1 problem:\n  cases/greet-a-visitor/prompt.md is missing`);
        expect(prepared).toEqual([]);
    });
});

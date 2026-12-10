import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { StartAgent } from '../src/agent-runs.ts';
import { ToolDirectories } from '../src/agent-tools.ts';
import { NOT_INSTALLED } from '../src/agents/index.ts';
import type { ServerRequest } from '../src/api-server.ts';
import { type RunArguments, runCases, type RunCasesDependencies, runTemporaryDirectory } from '../src/commands/run.ts';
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

describe("a run's temporary directory", () => {

    it("is in the system's, named by the run, short enough that a socket in it is too, as macOS needs its 104 bytes at most", () => {
        const system = '/var/folders/rp/93prf52n7hg86t938y7sr_f00000gn/T/';
        const directory = runTemporaryDirectory(system, 'aaaa0001');

        expect(directory).toBe('/var/folders/rp/93prf52n7hg86t938y7sr_f00000gn/T/skill-layouts-aaaa0001');
        // as tsx names its pipe, in <TMPDIR>/tsx-<uid>/<pid>.pipe
        expect(`${ directory }/tsx-501/12345.pipe`.length).toBeLessThanOrEqual(104);
    });
});

describe('the run command', () => {

    let root: string;
    let specs: string;
    let args: RunArguments;
    let prepared: Array<{ template: { directory: string, commit: string }, lockfile: string }>;
    let started: Array<{ command: string, cwd: string, env: NodeJS.ProcessEnv }>;
    let serverLogs: string[];
    let checks: string[];

    let requests: ServerRequest[];
    /** What the local API server logs of a request, as the agent's npm test makes one, or the harness's probe */
    const request = (probe = false): ServerRequest => ({ at: new Date().toISOString(), method: 'GET', path: '/v4/?expr=2%2B2', probe });

    const agent: StartAgent = async (command, _args, { cwd, env, stdout, stderr }) => {
        started.push({ command, cwd, env });
        writeFileSync(stdout, '{"type":"runStarted"}\n');
        writeFileSync(stderr, '');
        requests.push(request());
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
        withServer: (log, use) => (serverLogs.push(log), use({ urls: { mathjs: 'http://127.0.0.1:4170/v4/', frankfurter: 'http://127.0.0.1:4170/v1' }, requests: () => [ ...requests ] })),
        tools: ToolDirectories.of([ '/home/user/.nvm/versions/node/v24.11.0' ], '/home/user'),
        temporaryDirectory: id => join(root, 'tmp', id),
        startAgent: agent,
        versionOf: agent => `${ agent } 1.0.0`,
        locate: () => undefined,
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
        requests = [];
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

    it("fails, once every run has been tried, naming the runs that couldn't run the project's tests: those that made no request of the local API server, and those whose sandbox refused their tests or type check", async () => {
        const kiroStream = (text: string) => [
            { type: 'runStarted', data: { payloadSchema: 'acp' } },
            { type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call', toolCallId: '1', kind: 'execute', rawInput: { command: 'npm test' } } } },
            { type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed', rawOutput: text } } },
        ].map(event => JSON.stringify(event)).join('\n');
        const troubled: StartAgent = async (command, agentArgs, options) => {
            const finished = await agent(command, agentArgs, options);
            const id = options.cwd.split('/').at(-1);
            if (id === 'aaaa0001') {
                // a run that made no request of its own, while the harness probed the server
                requests.splice(-1, 1, request(true));
            }
            if (id === 'aaaa0003') {
                writeFileSync(options.stdout, `${ kiroStream('> mocha\n\nError: spawn EPERM\n    at ChildProcess.spawn (node:internal/child_process:420:11)') }\n`);
            }
            return finished;
        };
        const logged: string[] = [];

        await expect(runCases(args, dependencies({ startAgent: troubled, log: message => logged.push(message) }))).rejects.toThrow(
            "2 of 4 runs couldn't run the project's tests, so their results don't show what the agents can do: "
            + "aaaa0001 (copilot on greet-a-visitor: it made no request of the local API server, perhaps because the project's tests didn't run, or couldn't reach it), "
            + "aaaa0003 (kiro on greet-a-visitor: its sandbox refused the project's tests or type check: Error: spawn EPERM)",
        );
        expect(logged).toContain("1/4 aaaa0001: copilot on greet-a-visitor, exit 0, 0 s, but it made no request of the local API server, perhaps because the project's tests didn't run, or couldn't reach it");
        expect(started).toHaveLength(4);
        expect(existsSync(new ResultsDirectory(args.out, nodeFilesystem()).run('aaaa0003').diff)).toBe(true);
    });

    it("names only the first three processes a run's shell commands couldn't start, and how many more there were", async () => {
        const failing: StartAgent = async (command, agentArgs, options) => {
            const finished = await agent(command, agentArgs, options);
            const output = [ 1, 2, 3, 4, 5 ].map(n => `Error: spawn tool-${ n } EPERM`).join('\n');
            writeFileSync(options.stdout, `${ [
                { type: 'runStarted', data: { payloadSchema: 'acp' } },
                { type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call', toolCallId: '1', kind: 'execute', rawInput: { command: 'npm test' } } } },
                { type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed', rawOutput: output } } },
            ].map(event => JSON.stringify(event)).join('\n') }\n`);
            return finished;
        };

        await expect(runCases({ ...args, agents: [ 'kiro' ], repeats: 1 }, dependencies({ startAgent: failing }))).rejects.toThrow(
            "(kiro on greet-a-visitor: its sandbox refused the project's tests or type check: Error: spawn tool-1 EPERM | Error: spawn tool-2 EPERM | Error: spawn tool-3 EPERM, and 2 more)",
        );
    });

    it("reports a Copilot run whose shell commands Copilot's sandbox denied, by what they said", async () => {
        const npm = `npm error Cannot read package config ${ join(root, 'node', 'lib', 'node_modules', 'npm', 'package.json') }: operation not permitted`;
        const denying: StartAgent = async (command, agentArgs, options) => {
            const finished = await agent(command, agentArgs, options);
            writeFileSync(options.stdout, `${ [
                { type: 'session.start', data: {} },
                { type: 'tool.execution_start', data: { toolCallId: 'call_1', toolName: 'bash', arguments: { command: 'npm test' } } },
                { type: 'tool.execution_complete', data: {
                    toolCallId: 'call_1', success: true, sandboxed: true,
                    result: { content: `${ npm }\n<shellId: 1 completed with exit code 1>`, detailedContent: `${ npm }\n<shellId: 1 completed with exit code 1>` },
                    toolTelemetry: { properties: { sandboxApplied: 'true', shell_error_category: 'sandbox_denied' } },
                } },
                { type: 'result' },
            ].map(event => JSON.stringify(event)).join('\n') }\n`);
            return finished;
        };

        await expect(runCases({ ...args, agents: [ 'copilot' ], repeats: 1 }, dependencies({ startAgent: denying }))).rejects.toThrow(
            `aaaa0001 (copilot on greet-a-visitor: its sandbox refused the project's tests or type check: ${ npm })`,
        );
    });

    it("names, but doesn't fail on, the runs whose sandbox refused only commands other than the project's tests and type check, and saves what it refused in their results", async () => {
        let refusing = [ 'aaaa0003' ];
        const mocking: StartAgent = async (command, agentArgs, options) => {
            const finished = await agent(command, agentArgs, options);
            if (/aaaa000[34]$/.test(options.cwd) && refusing.includes(options.cwd.slice(-8))) {
                // as in a run whose agent wrote a mock server to /tmp, to check its assertion fails, and whose tests then ran
                writeFileSync(options.stdout, `${ [
                    { type: 'runStarted', data: { payloadSchema: 'acp' } },
                    { type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call', toolCallId: '1', kind: 'execute', rawInput: { command: 'cat > /tmp/mock.js <<EOF\nEOF' } } } },
                    { type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed', rawOutput: 'zsh:1: operation not permitted: /tmp/mock.js' } } },
                ].map(event => JSON.stringify(event)).join('\n') }\n`);
            }
            return finished;
        };
        const logged: string[] = [];

        await runCases(args, dependencies({ startAgent: mocking, log: message => logged.push(message) }));

        expect(logged).toContain('3/4 aaaa0003: kiro on greet-a-visitor, exit 0, 0 s, and its sandbox refused other commands: zsh:1: operation not permitted: /tmp/mock.js');
        expect(logged.at(-1)).toBe("1 of 4 runs was refused commands other than the project's tests and type check, as its results say: aaaa0003 (kiro on greet-a-visitor: zsh:1: operation not permitted: /tmp/mock.js)");

        logged.length = 0;
        await runCases({ ...args, out: join(root, 'one'), agents: [ 'kiro' ], repeats: 1 }, dependencies({ startAgent: mocking, randomness: scripted([ 'aaaa0003' ]), log: message => logged.push(message) }));
        expect(logged.at(-1)).toBe("1 of 1 run was refused commands other than the project's tests and type check, as its results say: aaaa0003 (kiro on greet-a-visitor: zsh:1: operation not permitted: /tmp/mock.js)");

        logged.length = 0;
        refusing = [ 'aaaa0003', 'aaaa0004' ];
        await runCases({ ...args, out: join(root, 'two') }, dependencies({ startAgent: mocking, log: message => logged.push(message) }));
        expect(logged.at(-1)).toMatch(/^2 of 4 runs were refused commands other than the project's tests and type check, as their results say: aaaa0003 \(kiro on greet-a-visitor: .*\), aaaa0004 \(/);
        const results = new ResultsDirectory(args.out, nodeFilesystem());
        expect(JSON.parse(readFileSync(results.run('aaaa0003').sandboxDenials, 'utf8'))).toEqual([
            { command: 'cat > /tmp/mock.js <<EOF\nEOF', line: 'zsh:1: operation not permitted: /tmp/mock.js', keepsChecksFromRunning: false },
        ]);
        expect(JSON.parse(readFileSync(results.run('aaaa0001').sandboxDenials, 'utf8'))).toEqual([]);
    });

    it("fails on a run whose zsh couldn't write a here-document in the same call as the type check, which says no path", async () => {
        const heredoc = "zsh:1: can't create temp file for here document: operation not permitted";
        const refusing: StartAgent = async (command, agentArgs, options) => {
            const finished = await agent(command, agentArgs, options);
            writeFileSync(options.stdout, `${ [
                { type: 'runStarted', data: { payloadSchema: 'acp' } },
                { type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call', toolCallId: '1', kind: 'execute', rawInput: { command: "cat > src/greeting.ts <<'EOF'\nexport const greeting = 'Hi';\nEOF\nnpx tsc --noEmit" } } } },
                { type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed', rawOutput: heredoc } } },
            ].map(event => JSON.stringify(event)).join('\n') }\n`);
            return finished;
        };

        await expect(runCases({ ...args, agents: [ 'kiro' ], repeats: 1 }, dependencies({ startAgent: refusing }))).rejects.toThrow(
            `1 of 1 run couldn't run the project's tests, so their results don't show what the agents can do: aaaa0001 (kiro on greet-a-visitor: its sandbox refused the project's tests or type check: ${ heredoc })`,
        );
    });

    it('expects no request of the local API server of a run whose case names no API', async () => {
        const definition = join(specs, 'cases', 'greet-a-visitor', 'case.json');
        writeFileSync(definition, readFileSync(definition, 'utf8').replace('"apis": [ "mathjs" ]', '"apis": []'));
        const silent: StartAgent = async (command, agentArgs, options) => {
            const finished = await agent(command, agentArgs, options);
            requests.pop();
            return finished;
        };

        await runCases(args, dependencies({ startAgent: silent }));

        expect(started).toHaveLength(4);
    });

    it("names the runs that couldn't be run, and those that couldn't run the project's tests, together", async () => {
        const troubled: StartAgent = async (command, agentArgs, options) => {
            const id = options.cwd.split('/').at(-1);
            if (id === 'aaaa0002') {
                throw new Error('spawn copilot ENOENT');
            }
            const finished = await agent(command, agentArgs, options);
            if (id === 'aaaa0004') {
                requests.pop();
            }
            return finished;
        };

        await expect(runCases(args, dependencies({ startAgent: troubled }))).rejects.toThrow(
            "1 of 4 runs couldn't be run: aaaa0002 (spawn copilot ENOENT); "
            + "1 of 4 runs couldn't run the project's tests, so their results don't show what the agents can do: aaaa0004 (kiro on greet-a-visitor: it made no request of the local API server, perhaps because the project's tests didn't run, or couldn't reach it)",
        );
    });

    it("gives every agent the directories its project's project.json names, each in the run's working copy", async () => {
        await runCases(args, dependencies());

        expect(started.length).toBe(4);
        for (const { cwd, env } of started) {
            expect(env.VISITORS_DIR).toBe(join(cwd, 'visitors'));
        }
    });

    it("starts each agent where the host's PATH has it, since the agent's own PATH may leave out the directory it's in", async () => {
        const host = { PATH: '/home/user/.local/bin:/usr/bin:/bin', HOME: '/home/user', KIRO_API_KEY: 'kiro-key', COPILOT_GITHUB_TOKEN: 'github_pat_1' };

        await runCases(args, dependencies({ host, locate: command => `/home/user/.local/bin/${ command }` }));

        expect(started.map(({ command }) => command)).toEqual([ 'copilot', 'copilot', 'kiro-cli', 'kiro-cli' ].map(command => `/home/user/.local/bin/${ command }`));
        expect(started.map(({ env }) => env.PATH)).toEqual(Array(4).fill('/usr/bin:/bin'));
    });

    it("lets Kiro's and Copilot's sandboxed commands read the tools it finds, and gives every agent a PATH without the user's other directories in their home", async () => {
        const host = { PATH: '/home/user/.sdkman/candidates/java/current/bin:/home/user/.nvm/versions/node/v24.11.0/bin:/usr/bin:/bin', HOME: '/home/user', KIRO_API_KEY: 'kiro-key', COPILOT_GITHUB_TOKEN: 'github_pat_1' };

        await runCases(args, dependencies({ host }));

        expect(started.map(({ env }) => env.PATH)).toEqual(Array(4).fill('/home/user/.nvm/versions/node/v24.11.0/bin:/usr/bin:/bin'));
        expect(started.map(({ env }) => env.TMPDIR)).toEqual([ 'aaaa0001', 'aaaa0002', 'aaaa0003', 'aaaa0004' ].map(id => join(root, 'tmp', id)));
        const kiroHome = started.find(({ command }) => command === 'kiro-cli')!.env.KIRO_HOME!;
        expect(readFileSync(join(kiroHome, 'settings', 'permissions.yaml'), 'utf8')).toContain('match: ["/home/user/.nvm/versions/node/v24.11.0/**"]');
        const copilotHome = started.find(({ command }) => command === 'copilot')!.env.COPILOT_HOME!;
        expect(JSON.parse(readFileSync(join(copilotHome, 'settings.json'), 'utf8')).sandbox.userPolicy.filesystem.readonlyPaths).toEqual([ '/home/user/.nvm/versions/node/v24.11.0' ]);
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

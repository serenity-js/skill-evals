// What the agents and the harness's checks get to see, and how the checks run: each with the basics of an environment,
// without credentials but an agent's own, and the checks sandboxed. --check-references runs its checks with these, and
// the command that runs the specs' cases is to.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { adapterOf, type Agent, type AgentHomes, AGENTS, credentialProblems, otherProblems } from './agents/index.ts';
import type { ApiServerUrls } from './api-server.ts';
import { complete } from './child-processes.ts';
import type { Config } from './config.ts';
import type { CommandResult } from './outcome.ts';
import { withLocalApi } from './project.ts';
import { checksSandboxFor, SANDBOX_EXEC, SANDBOX_VARIABLES, type SandboxPaths, sandboxPathsOf } from './sandbox.ts';

/** The command that runs an agent on a request, as its adapter, in agents/, says. */
export function agentCommand(agent: Agent, model: string, prompt: string): { command: string, args: string[] } {
    return adapterOf(agent).command(model, prompt);
}

// What the agents and the harness's commands get to see

// what a command line needs to work, and nothing that would identify or authorise anything
export const ENVIRONMENT_BASICS = [ 'PATH', 'HOME', 'USER', 'LANG', 'TERM', 'TMPDIR', 'SHELL' ];

function basicsOf(env: NodeJS.ProcessEnv): Record<string, string> {
    return Object.fromEntries(Object.entries(env)
        .filter((entry): entry is [ string, string ] => entry[1] !== undefined && (ENVIRONMENT_BASICS.includes(entry[0]) || entry[0].startsWith('LC_'))));
}

/** The names of an environment's variables, sorted, without their values, for the record. */
export function environmentNames(env: Record<string, string>): string[] {
    return Object.keys(env).sort();
}

/**
 * The environment of the harness's tsc and npm test in a run's directory: the basics, without any credentials, and the
 * directories the project's code reads and writes, by environment variable, each in the run's directory: JOBS_DIR and
 * RESULTS_DIR, unless a specs directory's project names its own.
 */
export function testEnvironment(env: NodeJS.ProcessEnv, directory: string, directories?: Record<string, string>): Record<string, string> {
    const reserved = Object.keys(directories ?? {}).find(isReservedVariable);
    if (reserved !== undefined) {
        throw new Error(`a project's directories can't be named ${ reserved }, which the harness's checks and their sandbox rely on`);
    }
    const projectDirectories = directories
        ? Object.fromEntries(Object.entries(directories).map(([ variable, path ]) => [ variable, join(directory, path) ]))
        : jobDirectoriesOf(directory);
    return { ...basicsOf(env), ...NO_PROXY, ...projectDirectories };
}

/**
 * Where request 9's calculation jobs pick up their job files, and write their results, side by side in the run's
 * directory. Every run gets them, so every run's environment is the same.
 */
export const JOBS_DIRECTORY = 'jobs';
export const RESULTS_DIRECTORY = 'job-results';

function jobDirectoriesOf(directory: string): { JOBS_DIR: string, RESULTS_DIR: string } {
    return { JOBS_DIR: join(directory, JOBS_DIRECTORY), RESULTS_DIR: join(directory, RESULTS_DIRECTORY) };
}

/**
 * Empties JOBS_DIR and RESULTS_DIR before the harness's own tsc and npm test, so that the files the agent's test runs
 * left can't make a scenario pass, e.g. one that names its job file the same way every time, and doesn't wait.
 */
export function emptyJobDirectories(directory: string): void {
    for (const jobDirectory of Object.values(jobDirectoriesOf(directory))) {
        rmSync(jobDirectory, { recursive: true, force: true });
    }
}

/** The local API server is reached directly, never through a proxy the environment, or a sandbox, may name. */
const NO_PROXY = { NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };

/**
 * Whether `name` is a variable the harness's checks, or their sandbox, rely on, which a project's directory can't be
 * named, since it would replace it: the basics, the locale, the proxies, and npm's configuration, its cache included,
 * which the sandbox reads.
 */
export function isReservedVariable(name: string): boolean {
    return [ ...ENVIRONMENT_BASICS, ...Object.keys(NO_PROXY), ...SANDBOX_VARIABLES ].includes(name) || name.startsWith('LC_') || /^npm_config_/i.test(name);
}

/**
 * The environment of one of the harness's checks in `directory`, and the paths of its sandbox. They come from the
 * host's environment, `env`, never from the checks' own, so that nothing the checks' environment holds can move the
 * home the sandbox protects. They're the host's values of the variables the checks get, HOME and TMPDIR, so npm's
 * cache is the one in HOME that the checks' npm uses.
 */
export function checksProcessOf(env: NodeJS.ProcessEnv, directory: string, directories?: Record<string, string>): { environment: Record<string, string>, paths: SandboxPaths } {
    return { environment: testEnvironment(env, directory, directories), paths: sandboxPathsOf(basicsOf(env), directory) };
}

/**
 * The environment of an agent's run in `directory`: the basics, with the run's HOME instead of the user's, the run's
 * other homes and npm's shared cache, JOBS_DIR and RESULTS_DIR, and only that agent's credential: KIRO_API_KEY for
 * Kiro, COPILOT_GITHUB_TOKEN for Copilot. So neither agent sees the other's, or GH_TOKEN, or anything else the user's
 * environment holds, such as cloud credentials.
 */
export function agentEnvironment(agent: Agent, homes: AgentHomes, env: NodeJS.ProcessEnv, directory: string): Record<string, string> {
    const credential = adapterOf(agent).credentialOf(env);
    return { ...basicsOf(env), ...homes, ...NO_PROXY, ...jobDirectoriesOf(directory), ...credential };
}

/**
 * What keeps the runs from starting, for the agents about to run only: their pins and credentials, Copilot's personal
 * skills, and the sandbox of the harness's checks. So a Kiro-only run starts without anything of Copilot's.
 */
export function preflightProblems(
    agents: Agent[], config: Config, env: NodeJS.ProcessEnv,
    { home, sandboxProblems: sandbox }: { home: string, sandboxProblems: () => string[] },
): string[] {
    const unpinned = agents.filter(agent => ! config.models[agent]);
    return [
        ...(unpinned.length > 0 ? [ `pin the model of ${ unpinned.join(' and ') } in skill-layouts/config.json before the runs` ] : []),
        ...credentialProblems(agents, env),
        ...otherProblems(agents, home),
        ...sandbox(),
    ];
}

/** A pin that takes whichever model the agent picks, for a robustness check, rather than a model of its own. */
export const AUTO = 'auto';

/**
 * Whether the model a run's stream reports is the pinned one: another model stops the evaluation, none is flagged.
 * With a pin of "auto", any model the stream reports is fine; result.json records it, and the summary breaks it down.
 */
export function modelProblem(pinned: string, reported: string[]): { stop: string | undefined, unreported: boolean } {
    if (reported.length === 0) {
        return { stop: undefined, unreported: true };
    }
    const others = reported.filter(model => model !== pinned);
    if (pinned === AUTO || others.length === 0) {
        return { stop: undefined, unreported: false };
    }
    return { stop: `the run used ${ others.join(', ') }, but config.json pins ${ pinned }`, unreported: false };
}

// what the harness installed, or the tests wrote, rather than what the agent changed. As the adapters declare them,
// they're the agents' own directories, such as .kiro, whole, and the skill directories the agents read outside them,
// such as .github/skills
const AGENT_DIRECTORIES = AGENTS.flatMap(agent => adapterOf(agent).skills.agentDirectories);
/** What the project's tests write, and its code's directories, rather than what the agent changed */
export const PROJECT_EXCLUSIONS = [ 'reports/', 'target/', `${ JOBS_DIRECTORY }/`, `${ RESULTS_DIRECTORY }/` ];
export const NOT_THE_AGENTS_CHANGES = [
    'node_modules/',
    ...new Set([
        ...AGENT_DIRECTORIES.map(directory => `${ directory }/`),
        ...AGENTS.flatMap(agent => adapterOf(agent).skills.reads)
            .filter(read => ! AGENT_DIRECTORIES.some(directory => read.startsWith(`${ directory }/`)))
            .map(read => `${ read }/`),
    ]),
    'skills-lock.json', 'package-lock.json', ...PROJECT_EXCLUSIONS,
];

/** Points the test script in a run's package.json at a local API server, keeping the file's formatting. */
export function pointAtLocalApi(directory: string, urls: ApiServerUrls): void {
    const manifest = join(directory, 'package.json');
    writeFileSync(manifest, `${ JSON.stringify(withLocalApi(JSON.parse(readFileSync(manifest, 'utf8')), urls.mathjs), null, 2) }\n`);
}

export type RunCommand = (command: string, args: string[], cwd: string, logFile: string, timeoutMinutes: number) => CommandResult;

export interface CheckOptions {
    env?: NodeJS.ProcessEnv;
    /** Run without sandbox-exec: only given --unsandboxed, where sandbox-exec isn't available */
    unsandboxed?: boolean;
    /** The sandbox-exec to run the checks under; another only in the specs, to stand in for its refusal */
    sandboxExec?: string;
    /** The directories the project's code reads and writes, by environment variable; JOBS_DIR and RESULTS_DIR without them */
    directories?: Record<string, string>;
}

/**
 * One of the harness's commands, such as tsc or npm test, in a run's directory, sandboxed, without credentials.
 * Throws CommandDidNotStart when the command couldn't start: a spawn error, such as ENOENT or EACCES, or sandbox-exec's
 * refusal. A command its timeout stopped returns a failure, whose log says it timed out.
 */
export function resultOf(command: string, args: string[], cwd: string, logFile: string, timeoutMinutes: number, { env = process.env, unsandboxed = false, sandboxExec = SANDBOX_EXEC, directories }: CheckOptions = {}): CommandResult {
    const { environment, paths } = checksProcessOf(env, cwd, directories);
    const isSandboxed = ! unsandboxed;
    const done = complete(command, args, {
        cwd, env: environment, timeoutMs: timeoutMinutes * 60_000, maxBuffer: 64 * 1024 * 1024,
        ...(isSandboxed ? { sandbox: { checks: checksSandboxFor(process.platform, { executable: sandboxExec }), paths } } : {}),
    });
    // a command killed by its timeout ran, and failed; that's the run's to answer for
    if (done.timedOut) {
        const log = `${ done.stdout }${ done.stderr }\n${ command } ${ args.join(' ') } timed out after ${ timeoutMinutes * 60 } s${ done.signal ? `, and was stopped with ${ done.signal }` : '' }\n`;
        writeFileSync(logFile, log);
        return { exitCode: done.status ?? 124, log, sandboxed: isSandboxed };
    }
    const result: CommandResult = done.failed
        ? { exitCode: done.status ?? 1, log: `${ done.stdout }${ done.stderr }`, sandboxed: isSandboxed }
        : { exitCode: 0, log: done.stdout, sandboxed: isSandboxed };
    writeFileSync(logFile, result.log);
    return result;
}


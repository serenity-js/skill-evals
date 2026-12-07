// What the agents and the harness's checks get to see, and how the checks run: each with the basics of an environment,
// without credentials but an agent's own, and the checks sandboxed. check-references runs its checks with these, and
// the command that runs the specs' cases is to.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { adapterOf, type Agent, type AgentHomes, AGENTS, credentialProblems, homeVariables, otherProblems } from './agents/index.ts';
import { complete } from './child-processes.ts';
import type { Config } from './config.ts';
import type { CommandResult } from './outcome.ts';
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
 * The directories a project's code reads and writes, by environment variable, as its project.json's `directories`
 * names them, such as JOBS_DIR and RESULTS_DIR, each in the run's directory. The agent and the harness's checks get the
 * same ones, so the code the agent tried is the code that's scored. It refuses a variable the harness relies on.
 */
function projectDirectoriesIn(directory: string, directories: Record<string, string>): Record<string, string> {
    const reserved = Object.keys(directories).find(isReservedVariable);
    if (reserved !== undefined) {
        throw new Error(`a project's directories can't be named ${ reserved }, which the harness, its checks or the agents rely on`);
    }
    return Object.fromEntries(Object.entries(directories).map(([ variable, path ]) => [ variable, join(directory, path) ]));
}

/**
 * The environment of the harness's tsc and npm test in a run's directory: the basics, without any credentials, and the
 * project's directories, each in the run's directory.
 */
export function testEnvironment(env: NodeJS.ProcessEnv, directory: string, directories: Record<string, string>): Record<string, string> {
    return { ...basicsOf(env), ...NO_PROXY, ...projectDirectoriesIn(directory, directories) };
}

/** The local API server is reached directly, never through a proxy the environment, or a sandbox, may name. */
const NO_PROXY = { NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };

/**
 * Whether `name` is a variable the harness's checks, their sandbox, or the agents rely on, which a project's directory
 * can't be named, since it would replace it: the basics, the locale, the proxies, npm's configuration, its cache
 * included, which the sandbox reads, and the agents' homes and credentials.
 */
export function isReservedVariable(name: string): boolean {
    return [ ...ENVIRONMENT_BASICS, ...Object.keys(NO_PROXY), ...SANDBOX_VARIABLES, ...homeVariables(), ...AGENTS.flatMap(agent => adapterOf(agent).credentials) ].includes(name)
        || name.startsWith('LC_') || /^npm_config_/i.test(name);
}

/**
 * The environment of one of the harness's checks in `directory`, and the paths of its sandbox. They come from the
 * host's environment, `env`, never from the checks' own, so that nothing the checks' environment holds can move the
 * home the sandbox protects. They're the host's values of the variables the checks get, HOME and TMPDIR, so npm's
 * cache is the one in HOME that the checks' npm uses.
 */
export function checksProcessOf(env: NodeJS.ProcessEnv, directory: string, directories: Record<string, string>): { environment: Record<string, string>, paths: SandboxPaths } {
    return { environment: testEnvironment(env, directory, directories), paths: sandboxPathsOf(basicsOf(env), directory) };
}

/**
 * The environment of an agent's run in `directory`: the basics, with the run's HOME instead of the user's, the run's
 * other homes and npm's shared cache, the project's `directories`, each in the run's directory, as the checks get
 * them, and only that agent's credential: KIRO_API_KEY for Kiro, COPILOT_GITHUB_TOKEN for Copilot. So neither agent
 * sees the other's, or GH_TOKEN, or anything else the user's environment holds, such as cloud credentials.
 */
export function agentEnvironment(agent: Agent, homes: AgentHomes, env: NodeJS.ProcessEnv, directory: string, directories: Record<string, string>): Record<string, string> {
    const credential = adapterOf(agent).credentialOf(env);
    return { ...basicsOf(env), ...homes, ...NO_PROXY, ...projectDirectoriesIn(directory, directories), ...credential };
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

export type RunCommand = (command: string, args: string[], cwd: string, logFile: string, timeoutMinutes: number) => CommandResult;

export interface CheckOptions {
    env?: NodeJS.ProcessEnv;
    /** Run without sandbox-exec: only given --unsandboxed, where sandbox-exec isn't available */
    unsandboxed?: boolean;
    /** The sandbox-exec to run the checks under; another only in the specs, to stand in for its refusal */
    sandboxExec?: string;
    /** The directories the project's code reads and writes, by environment variable, as its project.json names them */
    directories?: Record<string, string>;
}

/**
 * One of the harness's commands, such as tsc or npm test, in a run's directory, sandboxed, without credentials.
 * Throws CommandDidNotStart when the command couldn't start: a spawn error, such as ENOENT or EACCES, or sandbox-exec's
 * refusal. A command its timeout stopped returns a failure, whose log says it timed out.
 */
export function resultOf(command: string, args: string[], cwd: string, logFile: string, timeoutMinutes: number, { env = process.env, unsandboxed = false, sandboxExec = SANDBOX_EXEC, directories = {} }: CheckOptions = {}): CommandResult {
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


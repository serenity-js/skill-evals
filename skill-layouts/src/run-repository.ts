// A run's working copy as a git repository of its own, so that what the agent changed is a diff: against the commit
// the run started from, rather than HEAD, so an agent that commits its own work is still scored on it. The diff leaves
// out what the harness installed, the agents' own directories, and what the project's code and tests write.
import { join } from 'node:path';

import { adapterOf, AGENTS } from './agents/index.ts';
import type { run as runCommand } from './child-processes.ts';
import type { Filesystem } from './filesystem.ts';
import { GIT_SETTINGS, gitEnvironment } from './git.ts';

// the agents' own directories, such as .kiro, whole, and the skill directories they read outside them, such as
// .github/skills, as the adapters declare them
const AGENT_DIRECTORIES = AGENTS.flatMap(agent => adapterOf(agent).skills.agentDirectories);
const SKILL_DIRECTORIES = AGENTS.flatMap(agent => adapterOf(agent).skills.reads)
    .filter(read => ! AGENT_DIRECTORIES.some(directory => read === directory || read.startsWith(`${ directory }/`)));

/** What the harness installed, rather than what the agent changed */
const INSTALLED = [ 'node_modules/', 'package-lock.json', 'skills-lock.json' ];

const asDirectory = (path: string) => path.endsWith('/') ? path : `${ path }/`;

/**
 * What a run's diff leaves out, as git's exclude file names it: what the harness installed, the agents' own
 * directories and the skills linked for them, and what the project's tests and code write, its `ignored` paths and its
 * `directories`. Each once.
 */
export function exclusionsOf({ ignored = [], directories = {} }: { ignored?: readonly string[], directories?: Readonly<Record<string, string>> }): string[] {
    return [ ...new Set([
        ...INSTALLED,
        ...AGENT_DIRECTORIES.map(asDirectory),
        ...SKILL_DIRECTORIES.map(asDirectory),
        ...ignored,
        ...Object.values(directories).map(asDirectory),
    ]) ];
}

// the harness's commits are its own, whoever runs it, and sign nothing
const IDENTITY = [ '-c', 'user.name=skill-layouts', '-c', 'user.email=skill-layouts@localhost', '-c', 'commit.gpgsign=false' ];

export class RunRepository {

    private readonly run: typeof runCommand;
    private readonly filesystem: Pick<Filesystem, 'writeFile'>;
    private readonly host: NodeJS.ProcessEnv;

    /** `run` runs git; `host` is the environment git's is made from, without its GIT_* variables or configuration */
    constructor({ run, filesystem, host }: { run: typeof runCommand, filesystem: Pick<Filesystem, 'writeFile'>, host: NodeJS.ProcessEnv }) {
        this.run = run;
        this.filesystem = filesystem;
        this.host = host;
    }

    /**
     * Makes `directory` a repository, which leaves out `exclusions`, and commits it as it is, before the agent's run.
     * Returns the commit, which the run's diff is against.
     */
    start(directory: string, exclusions: readonly string[]): string {
        this.git(directory, 'init', '--quiet');
        // git reads a repository's own exclude file whatever core.excludesFile says
        this.filesystem.writeFile(join(directory, '.git', 'info', 'exclude'), `${ exclusions.join('\n') }\n`);
        this.git(directory, 'add', '--all');
        this.git(directory, 'commit', '--quiet', '--allow-empty', '--message', 'before the run');
        return this.git(directory, 'rev-parse', 'HEAD').trim();
    }

    /** What changed in `directory` since `start`, the commit the run started from, committed or not */
    diffSince(directory: string, start: string): string {
        this.git(directory, 'add', '--all');
        return this.git(directory, 'diff', '--cached', start);
    }

    private git(directory: string, ...args: string[]): string {
        return this.run('git', [ ...GIT_SETTINGS, ...IDENTITY, ...args ], { cwd: directory, env: gitEnvironment(this.host), maxBuffer: 64 * 1024 * 1024 });
    }
}

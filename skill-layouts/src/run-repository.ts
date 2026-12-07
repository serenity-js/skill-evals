// A run's working copy as a git repository of the harness's own, so that what the agent changed is a diff: against
// the commit the run started from, rather than HEAD, so an agent that commits its own work is still scored on it.
//
// The agent writes anything in its working copy, so nothing there decides what the harness's git does. Its repository
// is outside the working copy, so the agent's own .git, and the configuration in it, isn't the harness's. The paths
// the diff leaves out are literal pathspecs, with --force, so a .gitignore, an exclude file or a pattern of the
// agent's hides nothing; the working copy's .gitattributes aren't read; and the diff runs no external diff or
// textconv, and shows every file as text. git gets the host's basics, and none of its credentials.
import { basename, join, posix } from 'node:path';

import { adapterOf, AGENTS } from './agents/index.ts';
import type { run as runCommand } from './child-processes.ts';
import type { Filesystem } from './filesystem.ts';
import { GIT_SETTINGS, gitEnvironment } from './git.ts';
import { basicsOf } from './run-environment.ts';

// the agents' own directories, such as .kiro, whole, and the skill directories they read outside them, such as
// .github/skills, as the adapters declare them
const AGENT_DIRECTORIES = AGENTS.flatMap(agent => adapterOf(agent).skills.agentDirectories);
const SKILL_DIRECTORIES = AGENTS.flatMap(agent => adapterOf(agent).skills.reads)
    .filter(read => ! AGENT_DIRECTORIES.some(directory => read === directory || read.startsWith(`${ directory }/`)));

/** What the harness installed, rather than what the agent changed */
const INSTALLED = [ 'node_modules', 'package-lock.json', 'skills-lock.json' ];

/** A path as the working copy has it: relative to its top, without `./`, `..` along it or a trailing slash */
const normalised = (path: string) => posix.normalize(path).replace(/^\.\//, '').replace(/\/+$/, '');

/**
 * The paths a run's diff leaves out, each relative to the top of the working copy, and taken as a path, not a
 * pattern: what the harness installed, the agents' own directories and the skills linked for them, and what the
 * project's tests and code write, its `ignored` paths and its `directories`. Each once.
 */
export function exclusionsOf({ ignored = [], directories = {} }: { ignored?: readonly string[], directories?: Readonly<Record<string, string>> }): string[] {
    return [ ...new Set([ ...INSTALLED, ...AGENT_DIRECTORIES, ...SKILL_DIRECTORIES, ...ignored, ...Object.values(directories) ].map(normalised)) ];
}

/** Where a run started: its commit, which its diff is against, and the paths its diff leaves out */
export interface RunStart {
    readonly commit: string;
    readonly exclusions: readonly string[];
}

// the harness's commits are its own, whoever runs it, and sign nothing; attributes come from the empty tree, not the
// working copy's .gitattributes
const SETTINGS = [
    ...GIT_SETTINGS,
    '-c', 'user.name=skill-layouts', '-c', 'user.email=skill-layouts@localhost', '-c', 'commit.gpgsign=false',
    '-c', 'attr.tree=4b825dc642cb6eb9a060e54bf8d69288fbee4904',
];

export class RunRepository {

    private readonly run: typeof runCommand;
    private readonly filesystem: Pick<Filesystem, 'remove' | 'writeFile'>;
    private readonly host: NodeJS.ProcessEnv;
    private readonly repositories: string;

    /**
     * `run` runs git; `host` is the environment whose basics git gets; `repositories` is where the repositories are,
     * one for each working copy, named after it, outside them
     */
    constructor({ run, filesystem, host, repositories }: { run: typeof runCommand, filesystem: Pick<Filesystem, 'remove' | 'writeFile'>, host: NodeJS.ProcessEnv, repositories: string }) {
        this.run = run;
        this.filesystem = filesystem;
        this.host = host;
        this.repositories = repositories;
    }

    /**
     * Commits `directory` as it is, before the agent's run, but for `exclusions`, in a new repository of the harness's,
     * outside it. And gives the agent a repository in it, as a user's project has, with the same commit, which the
     * agent may use as it likes: the harness doesn't read it.
     */
    start(directory: string, exclusions: readonly string[]): RunStart {
        const gitDirectory = this.gitDirectoryOf(directory);
        this.filesystem.remove(gitDirectory);
        this.run('git', [ ...SETTINGS, 'init', '--quiet', '--bare', gitDirectory ], { env: this.environment() });
        this.add(directory, exclusions);
        this.git(directory, 'commit', '--quiet', '--allow-empty', '--message', 'before the run');

        this.run('git', [ ...SETTINGS, 'init', '--quiet' ], { cwd: directory, env: this.environment() });
        this.filesystem.writeFile(join(directory, '.git', 'info', 'exclude'), exclusions.map(path => `/${ path }`).join('\n') + '\n');
        this.run('git', [ ...SETTINGS, 'add', '--all' ], { cwd: directory, env: this.environment() });
        this.run('git', [ ...SETTINGS, 'commit', '--quiet', '--allow-empty', '--message', 'before the run' ], { cwd: directory, env: this.environment() });

        return { commit: this.git(directory, 'rev-parse', 'HEAD').trim(), exclusions };
    }

    /** What changed in `directory` since the run started, committed by the agent or not, but for what the run leaves out */
    diffSince(directory: string, start: RunStart): string {
        this.add(directory, start.exclusions);
        return this.git(directory, 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--text', start.commit);
    }

    private add(directory: string, exclusions: readonly string[]): void {
        this.git(directory, 'add', '--all', '--force', '--', '.', ...exclusions.map(path => `:(top,literal,exclude)${ path }`));
    }

    private gitDirectoryOf(directory: string): string {
        return join(this.repositories, `${ basename(directory) }.git`);
    }

    private environment(): NodeJS.ProcessEnv {
        return gitEnvironment(basicsOf(this.host));
    }

    private git(directory: string, ...args: string[]): string {
        return this.run('git', [ ...SETTINGS, '--git-dir', this.gitDirectoryOf(directory), '--work-tree', directory, ...args ], {
            cwd: directory, env: this.environment(), maxBuffer: 64 * 1024 * 1024,
        });
    }
}

// The examples of the rules the judge scores, as a calibration judges them: each one made into the change a run would
// have made, with the project before and after it and their diff, and the judge's ballot on it, against the verdict
// its directory says.
import { basename, join } from 'node:path';

import type { Blinding } from '../review.ts';
import type { Example } from '../rules.ts';
import type { Ballot, BallotResult } from './ballot.ts';
import { JudgeBrief, type JudgeRule } from './brief.ts';
import type { Filesystem } from './filesystem.ts';
import { type Commands, StartingProject } from './starting-project.ts';
import type { Verdict, VerdictName } from './verdict.ts';

/** An example, as the change a run would have made: the projects before and after it, their diff, and its request and reply, if it has them. */
export class ExampleChange {

    static of({ project, diff, request, reply }: { project: StartingProject, diff: string, request: string | undefined, reply: string | undefined }): ExampleChange {
        return new ExampleChange(project, diff, request, reply);
    }

    readonly project: StartingProject;
    /** The difference between before/ and after/, as a run's diff.patch has it, with the paths in the project */
    readonly diff: string;
    readonly request: string | undefined;
    readonly reply: string | undefined;

    private constructor(project: StartingProject, diff: string, request: string | undefined, reply: string | undefined) {
        this.project = project;
        this.diff = diff;
        this.request = request;
        this.reply = reply;
    }

    /** What the judge is given about it, to score `rule` alone */
    brief(rule: JudgeRule, blinding: Blinding): JudgeBrief {
        return JudgeBrief.ofExample({ request: this.request, diff: this.diff, reply: this.reply, rule, project: this.project }, blinding);
    }
}

/** What the git that builds an example's diff is told, so that no configuration of it changes the diff */
const GIT_SETTINGS = [
    '-c', 'core.quotePath=false',
    '-c', 'core.excludesFile=/dev/null',
    '-c', 'core.attributesFile=/dev/null',
    '-c', 'core.autocrlf=false',
    '-c', 'core.safecrlf=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'init.templateDir=',
];

/**
 * The environment that git gets: the harness's, without the GIT_* variables, which would otherwise name an index, an
 * object directory, a configuration file or more `-c` settings of their own, and with git's own configuration files
 * left out, so only the settings above apply. `/dev/null` is an empty configuration file on every system the harness
 * runs on.
 */
function gitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const harness = Object.fromEntries(Object.entries(env).filter(([ name ]) => ! name.startsWith('GIT_')));
    return { ...harness, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
}

/** The filesystem operations ExampleProjects needs */
export type ExampleFilesystem = Pick<Filesystem, 'readFile' | 'exists' | 'makeDirectory' | 'copy' | 'writeFile' | 'remove'>;

/** Makes examples into the changes a run would have made, with the commands it's given, and hashes what it made. */
export class ExampleProjects {

    private readonly commands: Pick<Commands, 'run'>;
    private readonly hashOf: (directory: string) => string;
    private readonly filesystem: ExampleFilesystem;

    constructor(commands: Pick<Commands, 'run'>, hashOf: (directory: string) => string, filesystem: ExampleFilesystem) {
        this.commands = commands;
        this.hashOf = hashOf;
        this.filesystem = filesystem;
    }

    /**
     * The example's change, with its project in `<directory>/before` and `<directory>/after`. A single-file example is
     * that file, at its name, in a project that had nothing before, as the patterns score it. A directory example is its
     * after/, and its before/, or an empty project without one, with its request.md and reply.md.
     */
    build(directory: string, example: Pick<Example, 'location' | 'path'>): ExampleChange {
        const { filesystem } = this;
        const before = join(directory, 'before');
        const after = join(directory, 'after');
        filesystem.remove(directory);
        filesystem.makeDirectory(before);
        filesystem.makeDirectory(after);
        const { location } = example;
        const isDirectory = filesystem.exists(join(location, 'after'));
        if (isDirectory) {
            filesystem.copy(join(location, 'after'), after);
            if (filesystem.exists(join(location, 'before'))) {
                filesystem.copy(join(location, 'before'), before);
            }
        }
        else {
            const content = filesystem.readFile(location);
            if (content === undefined) {
                throw new Error(`${ example.path } is gone: there's nothing to judge it on`);
            }
            filesystem.writeFile(join(after, basename(location)), content);
        }
        return ExampleChange.of({
            project: StartingProject.of(directory, `the example ${ example.path }`, { before: this.hashOf(before), after: this.hashOf(after) }),
            diff: this.diffOf(directory),
            request: isDirectory ? filesystem.readFile(join(location, 'request.md')) : undefined,
            reply: isDirectory ? filesystem.readFile(join(location, 'reply.md')) : undefined,
        });
    }

    /**
     * The difference between `<directory>/before` and `<directory>/after`, as `git diff --cached HEAD` shows a run's: each
     * side staged in a repository of its own, which nothing else sees, and is removed afterwards.
     *
     * The git it runs is given neither the configuration nor the environment of whoever runs the harness, so the diff
     * is the same on every machine: a developer's `core.autocrlf` would rewrite the change's line endings, their
     * `core.excludesFile` or an example's own .gitignore would leave a file out of it, `core.hooksPath` would run a
     * hook on every `git add`, `core.fsmonitor` would start a daemon per example on macOS, and `GIT_INDEX_FILE`, which
     * every git hook exports, would stage the example into somebody else's index. The judge reads this diff, and a
     * session is reused by a fingerprint taken over it, so a difference here is both a wrong brief and a session paid
     * for twice.
     */
    private diffOf(directory: string): string {
        const repository = join(directory, 'change.git');
        const git = (args: string[]) => this.commands.run('git', [ ...GIT_SETTINGS, `--git-dir=${ repository }`, ...args ], { cwd: directory, env: gitEnvironment(), stdio: 'pipe' });
        try {
            git([ 'init', '--quiet' ]);
            // --force as well as core.excludesFile, so an example's own .gitignore can't leave a file out either
            git([ `--work-tree=${ join(directory, 'before') }`, 'add', '--all', '--force' ]);
            const tree = git([ 'write-tree' ]).trim();
            git([ `--work-tree=${ join(directory, 'after') }`, 'add', '--all', '--force' ]);
            return git([ 'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', tree ]);
        }
        finally {
            this.filesystem.remove(repository);
        }
    }
}

/** The judge's ballot on an example of a rule, against the verdict the example's directory says it must get. */
export class JudgedExample {

    static of({ rule, path, expected, ballot }: { rule: string, path: string, expected: Verdict, ballot: Ballot }): JudgedExample {
        return new JudgedExample(rule, path, expected, ballot);
    }

    readonly rule: string;
    /** Its path in the specs directory, such as `rules/<rule>/fail/<example>` */
    readonly path: string;
    readonly expected: Verdict;
    readonly ballot: Ballot;

    private constructor(rule: string, path: string, expected: Verdict, ballot: Ballot) {
        this.rule = rule;
        this.path = path;
        this.expected = expected;
        this.ballot = ballot;
    }

    /** Whether the judge's majority gave it the verdict its directory says */
    isRight(): boolean {
        return this.ballot.majority === this.expected;
    }

    toJSON(): { rule: string, example: string, expected: VerdictName, judge: BallotResult, right: boolean, reasons: string[], judged: Ballot } {
        return { rule: this.rule, example: this.path, expected: this.expected.name, judge: this.ballot.result, right: this.isRight(), reasons: this.ballot.reasons(), judged: this.ballot };
    }
}

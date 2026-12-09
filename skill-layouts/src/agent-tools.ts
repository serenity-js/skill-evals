// The tools the agents' shell commands run from outside the run's directory, such as node for npm test and tsc. Kiro's
// sandbox closes the filesystem, but for the run's directory, the system's tool folders and what its rules allow, so
// the run's Kiro settings allow reads of these. Node.js gives up looking a command up on PATH at the first directory
// it can't read, with EPERM, so the agents' PATH leaves out the other directories in the user's home.
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';

/** The commands the projects' scripts and checks run, whose installations the agents' shell commands need */
export const TOOL_COMMANDS = [ 'node', 'npm', 'npx' ] as const;

/** Whether `path` is `directory` or inside it, both absolute, as they resolve, so that `//` or a trailing `/` doesn't count */
const isWithin = (path: string, directory: string) => {
    const [ inner, outer ] = [ resolve(path), resolve(directory) ];
    return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${ outer }${ sep }`);
};

/** The directories of the tools the agents' shell commands run, and the user's home directory, which they're found in or not */
export class ToolDirectories {

    /**
     * `directories`, in order, without repeats or those inside another, with `home`, the user's. It leaves out `/`,
     * and the home directory and any directory it's in, since a rule that let shell commands read one would open the
     * whole home directory, such as when n installs node in ~/bin, whose installation would be the home directory.
     */
    static of(directories: readonly string[], home: string): ToolDirectories {
        const safe = directories.map(directory => resolve(directory))
            .filter(directory => directory !== sep && ! (home !== '' && isWithin(home, directory)));
        const distinct = safe.filter((directory, index) => safe.indexOf(directory) === index);
        return new ToolDirectories(distinct.filter(directory => ! distinct.some(other => other !== directory && isWithin(directory, other))), home);
    }

    readonly directories: readonly string[];
    /** The user's home directory, which the agents' sandboxes close, but for the tools' directories in it */
    readonly home: string;

    private constructor(directories: readonly string[], home: string) {
        this.directories = directories;
        this.home = home;
    }

    /**
     * `path`, a PATH, without its directories in the user's home directory but the tools', and without its relative
     * ones, so that node, looking a command up on it, reaches no directory the agent's sandbox closes. With no home
     * directory, or `/` as it, which every directory would be in, it leaves out only the relative ones.
     */
    pathFrom(path: string): string {
        const filtered = this.home !== '' && resolve(this.home) !== sep;
        return path.split(delimiter)
            .filter(entry => isAbsolute(entry))
            .filter(entry => ! filtered || ! isWithin(entry, this.home) || this.directories.some(directory => isWithin(entry, directory)))
            .join(delimiter);
    }

    toString(): string {
        return this.directories.join(', ');
    }

    toJSON(): { directories: readonly string[], home: string } {
        return { directories: this.directories, home: this.home };
    }
}

/** What ToolFinder looks a command up with */
export interface ToolLookup {
    realpath(path: string): string;
    isExecutable(path: string): boolean;
}

export function nodeToolLookup(): ToolLookup {
    return {
        realpath: path => realpathSync(path),
        isExecutable: path => {
            try {
                accessSync(path, constants.X_OK);
                return statSync(path).isFile();
            }
            catch {
                return false;
            }
        },
    };
}

/** Finds the tools' directories, as the host's PATH has them */
export class ToolFinder {

    private readonly lookup: ToolLookup;

    constructor(lookup: ToolLookup) {
        this.lookup = lookup;
    }

    /**
     * The directories of `commands`, as the first of `host.PATH`'s directories that has each finds it: that directory,
     * and the installation the command resolves to, such as ~/.nvm/versions/node/v24.11.0 for its bin/node. A
     * version manager, such as fnm, may link the command into a directory of its own, outside its installation.
     */
    find(host: NodeJS.ProcessEnv, commands: readonly string[] = TOOL_COMMANDS): ToolDirectories {
        const directories = commands.flatMap(command => {
            const found = this.locate(command, host);
            return found === undefined ? [] : [ dirname(found), dirname(dirname(this.lookup.realpath(found))) ];
        });
        return ToolDirectories.of(directories, host.HOME ?? '');
    }

    /**
     * Where `command` is, in the first of `host.PATH`'s absolute directories that has it, as a shell would find it,
     * links unresolved, or `undefined`. The agents are started from where this finds them, since their PATH leaves out
     * the directories in the user's home that aren't the tools', which the agents' CLIs may be installed in.
     */
    locate(command: string, host: NodeJS.ProcessEnv): string | undefined {
        return (host.PATH ?? '').split(delimiter)
            .filter(entry => isAbsolute(entry))
            .map(entry => join(entry, command))
            .find(candidate => this.lookup.isExecutable(candidate));
    }
}

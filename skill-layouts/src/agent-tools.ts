// The tools the agents' shell commands run from outside the run's directory, such as node for npm test and tsc. Kiro's
// sandbox closes the filesystem, but for the run's directory, the system's tool folders and what its rules allow, so
// the run's Kiro settings allow reads of these. Node.js gives up looking a command up on PATH at the first directory
// it can't read, with EPERM, so the agents' PATH leaves out the other directories in the user's home.
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';

/** The commands the projects' scripts and checks run, whose installations the agents' shell commands need */
export const TOOL_COMMANDS = [ 'node', 'npm', 'npx' ] as const;

/** Whether `path` is `directory` or inside it, both absolute, as they resolve, so that `//` or a trailing `/` doesn't count */
const isWithin = (path: string, directory: string) => {
    const [ inner, outer ] = [ resolve(path), resolve(directory) ];
    return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${ outer }${ sep }`);
};

/**
 * The directories of the tools the agents' shell commands run, and the user's home directory, as each of the ways to
 * it spells it, which the tools are found in or not
 */
export class ToolDirectories {

    /**
     * `directories`, in order, without repeats or those inside another, with `homes`, the spellings of the user's home
     * directory: as HOME has it, as the account has it, and each as it resolves through links. It leaves out `/`, and
     * the home directory and any directory it's in, since a rule that let shell commands read one would open the whole
     * home directory, such as when n installs node in ~/bin, whose installation would be the home directory.
     */
    static of(directories: readonly string[], homes: string | readonly string[]): ToolDirectories {
        const spellings = (typeof homes === 'string' ? [ homes ] : homes).filter(home => home !== '');
        const unique = (paths: string[]) => paths.filter((path, index) => paths.indexOf(path) === index);
        const safe = unique(directories.map(directory => resolve(directory))
            .filter(directory => directory !== sep && ! spellings.some(home => isWithin(home, directory))));
        return new ToolDirectories(safe.filter(directory => ! safe.some(other => other !== directory && isWithin(directory, other))), unique(spellings));
    }

    readonly directories: readonly string[];
    /** The spellings of the user's home directory, which the agents' sandboxes close, but for the tools' directories in it */
    readonly homes: readonly string[];

    private constructor(directories: readonly string[], homes: readonly string[]) {
        this.directories = directories;
        this.homes = homes;
    }

    /**
     * `path`, a PATH, without its directories in the user's home directory, however it's spelled, but the tools', and
     * without its relative ones, so that node, looking a command up on it, reaches no directory the agent's sandbox
     * closes. A home directory of `/`, which every directory would be in, doesn't count.
     */
    pathFrom(path: string): string {
        const homes = this.homes.filter(home => resolve(home) !== sep);
        return path.split(delimiter)
            .filter(entry => isAbsolute(entry))
            .filter(entry => ! homes.some(home => isWithin(entry, home))
                || this.directories.some(directory => isWithin(entry, directory)))
            .join(delimiter);
    }

    toString(): string {
        return this.directories.join(', ');
    }

    toJSON(): { directories: readonly string[], homes: readonly string[] } {
        return { directories: this.directories, homes: this.homes };
    }
}

/** What ToolFinder looks a command up with */
export interface ToolLookup {
    realpath(path: string): string;
    isExecutable(path: string): boolean;
    /** The home directory of the account the harness runs as, whatever HOME says */
    userHome(): string;
}

export function nodeToolLookup(): ToolLookup {
    return {
        realpath: path => realpathSync(path),
        userHome: () => userInfo().homedir,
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
            return found === undefined ? [] : [ dirname(found), installationOf(command, this.lookup.realpath(found)) ];
        });
        const homes = [ host.HOME ?? '', this.lookup.userHome() ].filter(home => home !== '');
        return ToolDirectories.of(directories, [ ...homes, ...homes.flatMap(home => this.resolved(home)) ]);
    }

    /** `path` as it resolves through links, or nothing when it isn't there */
    private resolved(path: string): string[] {
        try {
            return [ this.lookup.realpath(path) ];
        }
        catch {
            return [];
        }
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

/**
 * The installation of `command`, from where it resolves, `real`: the directory above bin/ for an installation's
 * own executable, such as ~/.nvm/versions/node/v24.11.0 for its bin/node, or lib/node_modules/npm for npm's bin/npm-cli.js.
 * For anything else, such as a version manager's shim linked to its own executable, it's only the directory that
 * executable is in, so that the rule that lets shell commands read it opens no more of the home directory than that.
 */
function installationOf(command: string, real: string): string {
    const isInstallations = basename(dirname(real)) === 'bin'
        && (basename(real) === command || (basename(dirname(dirname(real))) === 'npm' && basename(real) === `${ command }-cli.js`));
    return isInstallations ? dirname(dirname(real)) : dirname(real);
}

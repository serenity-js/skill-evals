// The paths a specs directory names in a project, such as its directories and its replacements' files, and the files
// its fixture and its cases' references copy into a working copy. The harness writes and deletes them itself, outside
// the checks' sandbox, so each one must lead inside the working copy: as project.json names it, which --validate
// checks, and through whatever links the working copy has, which only the working copy can tell.
import { isAbsolute, posix, relative, sep } from 'node:path';

import type { Filesystem } from './judging/filesystem.ts';

/** Why a path a project.json names isn't inside the project: it's outside it, or it's the project itself */
export type ProjectPathProblem = 'outside' | 'itself';

/** What's wrong with `path`, as a project.json names it, relative to the project; undefined when it's a path inside it */
export function projectPathProblem(path: string): ProjectPathProblem | undefined {
    if (isAbsolute(path) || posix.isAbsolute(path) || /^[a-z]:/i.test(path) || path.includes('\\')) {
        return 'outside';
    }
    const normalised = posix.normalize(path);
    if (normalised === '.' || normalised === './') {
        return 'itself';
    }
    return normalised === '..' || normalised.startsWith('../') ? 'outside' : undefined;
}

/** A variable's name, as the shell takes it */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isVariableName(name: string): boolean {
    return VARIABLE_NAME.test(name);
}

/** A path the harness won't write or delete, since it leads outside the working copy it's in */
export class RefusedPath extends Error {}

/** Resolves paths in a working copy through its links, and refuses those that lead outside it. */
export class WorkingCopyPaths {

    private readonly filesystem: Pick<Filesystem, 'resolve'>;

    constructor(filesystem: Pick<Filesystem, 'resolve'>) {
        this.filesystem = filesystem;
    }

    /**
     * `path`, in the working copy `root`, with every link along it resolved, to write or delete. It throws, with
     * `problem` given why, when the path leads outside `root`, or to `root` itself, or through a link to nothing,
     * which a write would create outside it.
     */
    inside(root: string, path: string, problem: (why: string) => string): string {
        let base: string;
        let target: string;
        try {
            base = this.filesystem.resolve(root);
            target = this.filesystem.resolve(`${ root }${ sep }${ path }`);
        }
        catch (error) {
            throw new RefusedPath(problem((error as Error).message));
        }
        const within = relative(base, target);
        if (within === '') {
            throw new RefusedPath(problem('leads to the working copy itself'));
        }
        if (within === '..' || within.startsWith(`..${ sep }`) || isAbsolute(within)) {
            throw new RefusedPath(problem(`leads outside the working copy, to ${ target }`));
        }
        return target;
    }
}

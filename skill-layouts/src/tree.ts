// Walking a directory tree without following symbolic links. The harness reads the specs directory's trees, which are
// untrusted, so a walk that followed a link could read files outside the specs directory, or crash on one it can't
// read. A specs directory may have no links (specs.ts refuses them), so a link here is skipped, not descended into. Nor
// may it have a .git, which git would take for a repository's, so the walk refuses one, rather than read it as files.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { gitEntryProblem, isGitEntry } from './git.ts';

/**
 * The paths of the real files under `directory`, at any depth, relative to it, with `/` between directories, in order.
 * It doesn't follow symbolic links, and leaves them out: neither a linked file nor anything under a linked directory is
 * listed. It throws at a .git, a directory or a file, in any case.
 */
export function filesUnder(directory: string): string[] {
    const files: string[] = [];
    const walk = (location: string): void => {
        for (const entry of readdirSync(location, { withFileTypes: true })) {
            if (isGitEntry(entry.name)) {
                throw new Error(gitEntryProblem(join(location, entry.name)));
            }
            // a symbolic link is neither a file nor a directory here, so it's skipped, and never descended into
            if (entry.isFile()) {
                files.push(relative(directory, join(location, entry.name)).split(sep).join('/'));
            }
            else if (entry.isDirectory()) {
                walk(join(location, entry.name));
            }
        }
    };
    walk(directory);
    return files.sort();
}

/** A SHA-256 of a file, or of a directory's files: their paths, relative to it, and their contents. Like filesUnder, it leaves out the symbolic links under a directory, and throws at a .git. A path that isn't there hashes as nothing. */
export function hashOf(path: string): string {
    const hash = createHash('sha256');
    if (existsSync(path) && statSync(path).isFile()) {
        hash.update(readFileSync(path));
    }
    else if (existsSync(path)) {
        for (const file of filesUnder(path)) {
            hash.update(file).update('\0').update(readFileSync(join(path, file))).update('\0');
        }
    }
    return `sha256:${ hash.digest('hex') }`;
}

// Walking a directory tree without following symbolic links. The harness copies and reads the specs directory's trees
// outside the checks' sandbox, so a link left in one by mistake, such as one into its author's home directory, would
// bring files from outside the specs directory into a run. A specs directory may have no links (specs.ts refuses
// them), so a link here is skipped, not descended into. Nor may it have a .git, such as a clone left in an example,
// which git would take for a repository's, so the walk refuses one, rather than read it as files.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';

import fg from 'fast-glob';

import { gitEntryProblem, isGitEntry } from './git.ts';

/** What every walk of a specs directory's tree is given: hidden entries too, and no link followed */
export const WALK = { dot: true, followSymbolicLinks: false } as const;

/**
 * The .git entries under `directory`, directories or files, in any case, relative to it, with `/` between
 * directories, in order, leaving out any inside another, and any under `leftOut`, paths relative to `directory`,
 * which it doesn't walk into. fast-glob walks into a .git all the same: it can't skip a directory's contents and still
 * list the directory.
 */
export function gitEntriesUnder(directory: string, leftOut: readonly string[] = []): string[] {
    // .git in any case, by the pattern, so that the paths left out are matched in their own case, as git matches them
    return fg.sync('**/.[gG][iI][tT]', { ...WALK, cwd: directory, onlyFiles: false, caseSensitiveMatch: true, ignore: leftOut.map(path => `${ fg.escapePath(path) }/**`) })
        .filter(path => path.split('/').slice(0, -1).every(segment => ! isGitEntry(segment)))
        .sort();
}

/**
 * The paths of the real files under `directory`, at any depth, relative to it, with `/` between directories, in order.
 * It doesn't follow symbolic links, and leaves them out: neither a linked file nor anything under a linked directory is
 * listed. It throws at a .git, a directory or a file, in any case, and lists nothing for a directory that isn't there.
 */
export function filesUnder(directory: string): string[] {
    const [ git ] = gitEntriesUnder(directory);
    if (git !== undefined) {
        throw new Error(gitEntryProblem(join(directory, git)));
    }
    return fg.sync('**', { ...WALK, cwd: directory, onlyFiles: true }).sort();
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

/**
 * A SHA-256 of everything under `directory`, as it is: each entry's path, kind and mode, a file's contents, and where a
 * link points, without following it. So it changes with any file, link or directory added, removed or changed, its
 * mode too, hidden ones too, as the harness's repository of a run would, were the agent to write in it. A file counts
 * by its contents' own SHA-256, of a fixed length, so no file's contents can pass for other entries.
 */
export function fingerprintOf(directory: string): string {
    const hash = createHash('sha256');
    const entries = fg.sync('**', { ...WALK, cwd: directory, onlyFiles: false, objectMode: true }).sort((one, other) => one.path.localeCompare(other.path));
    for (const { path, dirent } of entries) {
        const location = join(directory, path);
        if (dirent.isSymbolicLink()) {
            hash.update(`link\0${ path }\0${ readlinkSync(location) }\0`);
            continue;
        }
        const mode = (lstatSync(location).mode & 0o7777).toString(8);
        if (dirent.isFile()) {
            hash.update(`file\0${ path }\0${ mode }\0${ createHash('sha256').update(readFileSync(location)).digest('hex') }\0`);
        }
        else {
            hash.update(`${ dirent.isDirectory() ? 'directory' : 'other' }\0${ path }\0${ mode }\0`);
        }
    }
    return `sha256:${ hash.digest('hex') }`;
}

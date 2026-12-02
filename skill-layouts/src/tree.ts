// Walking a directory tree without following symbolic links. The harness reads the specs directory's trees, which are
// untrusted, so a walk that followed a link could read files outside the specs directory, or crash on one it can't
// read. A specs directory may have no links (specs.ts refuses them), so a link here is skipped, not descended into.
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * The paths of the real files under `directory`, at any depth, relative to it, with `/` between directories, in order.
 * It doesn't follow symbolic links, and leaves them out: neither a linked file nor anything under a linked directory is
 * listed.
 */
export function filesUnder(directory: string): string[] {
    const files: string[] = [];
    const walk = (location: string): void => {
        for (const entry of readdirSync(location, { withFileTypes: true })) {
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

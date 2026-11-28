// pnpm run eval:build-layouts -- --serenity-js <clone>
//
// Rebuilds layout B's core skill from a serenity-js clone's packages/core/skills/serenity-js-screenplay, the skill
// @serenity-js/core ships, with SKILL.md and its files under references/, file for file. Layouts A and C were derived
// from it by moving its sections between skills, until the skill moved sections into references/changing-existing-code.md,
// which A and C have no place for. They're retired with the layouts, so they're left as they're committed.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { evalRoot } from './layouts.ts';

/** The files of a skill, by their paths relative to the skill's directory, e.g. `references/tasks.md`. */
export type CoreSkills = Map<string, string>;

/** Every file of the serenity-js-screenplay skill, by its path relative to the skill's directory, e.g. `references/tasks.md`. */
export function readScreenplaySkill(directory: string): CoreSkills {
    return new Map(readdirSync(directory, { recursive: true, encoding: 'utf8' })
        .filter(file => statSync(join(directory, file)).isFile())
        .sort()
        .map(file => [ file.split(sep).join('/'), readFileSync(join(directory, file), 'utf8') ]));
}

/** Layout B's core skill, by its paths relative to layouts/, e.g. `b/core/serenity-js-screenplay/references/tasks.md`: the serenity-js-screenplay skill as it is. */
export function buildLayouts(screenplay: CoreSkills): Map<string, string> {
    if (! screenplay.has('SKILL.md')) {
        throw new Error('the serenity-js-screenplay skill has no SKILL.md');
    }
    return new Map([ ...screenplay ].map(([ file, content ]) => [ `b/core/serenity-js-screenplay/${ file }`, content ]));
}

/** Replaces layout B's core skills with the built ones, removing any file the build doesn't have, and leaves A's and C's as they are. */
export function writeLayouts(built: Map<string, string>, root: string = join(evalRoot, 'layouts')): void {
    rmSync(join(root, 'b', 'core'), { recursive: true, force: true });
    for (const [ path, content ] of built) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
    }
}

const USAGE = 'usage: eval:build-layouts -- --serenity-js <clone>';

export function parseBuildArguments(argv: string[], cwd: string): { screenplaySkill: string } {
    const rest = argv.filter(argument => argument !== '--');
    const index = rest.indexOf('--serenity-js');
    const clone = index === -1 ? undefined : rest[index + 1];
    if (! clone || clone.startsWith('--') || rest.length !== 2) {
        throw new Error(USAGE);
    }
    return { screenplaySkill: join(resolve(cwd, clone), 'packages', 'core', 'skills', 'serenity-js-screenplay') };
}

if (import.meta.main) {
    try {
        const { screenplaySkill } = parseBuildArguments(process.argv.slice(2), process.cwd());
        const built = buildLayouts(readScreenplaySkill(screenplaySkill));
        writeLayouts(built);
        console.log(`eval:build-layouts: ${ built.size } files of layout B rebuilt from ${ screenplaySkill }; layouts A and C are left as they're committed`);
    }
    catch (error) {
        console.error(`eval:build-layouts: ${ (error as Error).message }`);
        process.exitCode = 1;
    }
}

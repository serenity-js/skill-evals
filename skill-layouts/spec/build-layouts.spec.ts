import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildLayouts, parseBuildArguments, readScreenplaySkill, writeLayouts } from '../src/build-layouts.ts';
import { evalRoot } from '../src/layouts.ts';

const layouts = join(evalRoot, 'layouts');

/** Every file of a layout's core skills, relative to layouts/, e.g. `b/core/serenity-js-screenplay/references/tasks.md`. */
const committed = (layout: string, root = layouts) => readdirSync(join(root, layout, 'core'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => `${ layout }/core/${ join(entry.parentPath, entry.name).slice(join(root, layout, 'core').length + 1).split(sep).join('/') }`)
    .sort();

describe('buildLayouts', () => {

    // layout B is serenity-js's serenity-js-screenplay skill as it is, so it's the fixture the layout is rebuilt from
    const screenplay = readScreenplaySkill(join(layouts, 'b', 'core', 'serenity-js-screenplay'));
    const withFile = (file: string, content: string) => new Map([ ...screenplay, [ file, content ] ]);

    it("builds layout B from the skill, file for file, byte for byte as it's committed", () => {
        const built = buildLayouts(screenplay);

        expect([ ...built.keys() ].sort()).toEqual(committed('b'));
        for (const [ path, content ] of built) {
            expect(content, path).toBe(readFileSync(join(layouts, path), 'utf8'));
        }
    });

    it('copies a file the skill adds, as it added references/changing-existing-code.md', () => {
        const built = buildLayouts(withFile('references/more.md', 'More.\n'));

        expect(built.get('b/core/serenity-js-screenplay/references/more.md')).toBe('More.\n');
    });

    it("builds nothing for layouts A and C, which stay as they're committed, since they're retired with the layouts", () => {
        expect([ ...buildLayouts(screenplay).keys() ].filter(path => ! path.startsWith('b/'))).toEqual([]);
    });

    it('refuses a skill without its SKILL.md', () => {
        expect(() => buildLayouts(new Map([ ...screenplay ].filter(([ file ]) => file !== 'SKILL.md'))))
            .toThrow('the serenity-js-screenplay skill has no SKILL.md');
    });
});

describe('writeLayouts', () => {

    let root: string;
    const write = (path: string, content: string) => {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
    };

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-build-'));
        write('a/core/serenity-js-writing-tasks/SKILL.md', 'A\n');
        write('b/core/serenity-js-screenplay/references/gone.md', 'Gone\n');
        write('c/core/serenity-js-writing-tasks/SKILL.md', 'C\n');
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("replaces layout B's core skills with the built ones, and leaves A's and C's as they are", () => {
        writeLayouts(new Map([ [ 'b/core/serenity-js-screenplay/SKILL.md', 'B\n' ] ]), root);

        expect(committed('b', root)).toEqual([ 'b/core/serenity-js-screenplay/SKILL.md' ]);
        expect(readFileSync(join(root, 'a/core/serenity-js-writing-tasks/SKILL.md'), 'utf8')).toBe('A\n');
        expect(readFileSync(join(root, 'c/core/serenity-js-writing-tasks/SKILL.md'), 'utf8')).toBe('C\n');
    });
});

describe('eval:build-layouts', () => {

    it("reads the serenity-js-screenplay skill of the serenity-js clone it's given", () => {
        expect(parseBuildArguments([ '--', '--serenity-js', '../serenity-js' ], '/work/kiro')).toEqual({ screenplaySkill: '/work/serenity-js/packages/core/skills/serenity-js-screenplay' });
    });

    it('needs the serenity-js clone', () => {
        expect(() => parseBuildArguments([], '/work/kiro')).toThrow('usage: eval:build-layouts -- --serenity-js <clone>');
    });
});

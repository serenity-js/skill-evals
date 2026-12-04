import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { evalRoot, FILES_FOR, PACKAGES_WITH_SKILLS } from '../src/layouts.ts';
import { scoreLoading, scoreReads } from '../src/loading.ts';
import type { SkillRead } from '../src/streams.ts';

const read = (file: string): SkillRead => ({ file, via: 'read' });

describe('scoreLoading', () => {

    // nothing rebuilds layouts/ any more, so a file renamed or removed by hand would make the loading score drop silently
    it.each(Object.keys(FILES_FOR) as Array<keyof typeof FILES_FOR>)('finds every file it needs in layout %s, in one of its packages', layout => {
        const missing = Object.values(FILES_FOR[layout])
            .filter(file => ! PACKAGES_WITH_SKILLS.some(pkg => existsSync(join(evalRoot, 'layouts', layout, pkg, file))));

        expect(missing).toEqual([]);
    });

    it('counts a run as loading the right skills when it read the file that holds each building block the request needs', () => {
        const score = scoreLoading('b', [ 'tasks', 'questions' ], [
            read('serenity-js-screenplay/SKILL.md'),
            read('serenity-js-screenplay/references/tasks.md'),
            read('serenity-js-screenplay/references/questions.md'),
        ]);

        expect(score).toEqual({
            needed: [ 'serenity-js-screenplay/references/questions.md', 'serenity-js-screenplay/references/tasks.md' ],
            read: [ 'serenity-js-screenplay/SKILL.md', 'serenity-js-screenplay/references/questions.md', 'serenity-js-screenplay/references/tasks.md' ],
            missing: [],
            right: true,
        });
    });

    it("doesn't, when a needed file wasn't read, even if the skill's SKILL.md was", () => {
        const score = scoreLoading('b', [ 'tasks' ], [ { file: 'serenity-js-screenplay/SKILL.md', via: 'skill-tool' } ]);

        expect(score?.missing).toEqual([ 'serenity-js-screenplay/references/tasks.md' ]);
        expect(score?.right).toBe(false);
    });

    it('needs one file for building blocks that share one, as interactions and abilities do in layout A', () => {
        const score = scoreLoading('a', [ 'interactions', 'abilities' ], [ read('serenity-js-writing-interactions-and-abilities/SKILL.md') ]);

        expect(score?.needed).toEqual([ 'serenity-js-writing-interactions-and-abilities/SKILL.md' ]);
        expect(score?.right).toBe(true);
    });

    it.each([
        [ 'reading its SKILL.md with a file-reading tool', 'read' ],
        [ "loading it with the agent's skill tool",       'skill-tool' ],
    ] as const)('counts %s as loading a skill', (_, via) => {
        const score = scoreLoading('a', [ 'tasks' ], [ { file: 'serenity-js-writing-tasks/SKILL.md', via } ]);

        expect(score?.right).toBe(true);
    });

    it('counts a run of the control as right only when it read no skills', () => {
        expect(scoreLoading('c', [], [])?.right).toBe(true);
        expect(scoreLoading('c', [], [ read('serenity-js-writing-tests/SKILL.md') ])?.right).toBe(false);
    });

    it('needs, for changing existing code, the file that holds it: its own in layout B, and the tasks skill in A and C, which keep its sections there', () => {
        expect(scoreLoading('b', [ 'changing-existing-code' ], [])?.needed).toEqual([ 'serenity-js-screenplay/references/changing-existing-code.md' ]);
        expect(scoreLoading('a', [ 'tasks', 'changing-existing-code' ], [])?.needed).toEqual([ 'serenity-js-writing-tasks/SKILL.md' ]);
        expect(scoreLoading('c', [ 'changing-existing-code' ], [])?.needed).toEqual([ 'serenity-js-writing-tasks/SKILL.md' ]);
    });

    it('scores reads against the files a run recorded it needed, as a reparse does', () => {
        expect(scoreReads([ 'serenity-js-screenplay/questions.md' ], [ read('serenity-js-screenplay/questions.md') ])).toEqual({
            needed: [ 'serenity-js-screenplay/questions.md' ],
            read: [ 'serenity-js-screenplay/questions.md' ],
            missing: [],
            right: true,
        });
    });

    it("doesn't score the layout without skills", () => {
        expect(scoreLoading('none', [ 'tasks' ], [])).toBeUndefined();
    });
});

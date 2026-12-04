// The layouts the recorded rounds evaluated, and the file each kept the text about each building block of a
// Serenity/JS test in, which a run's loading is scored against. Their skills are gone with the layouts evaluation.

export const evalRoot = import.meta.dirname.replace(/[/\\]src$/, '');

export const LAYOUTS = [ 'none', 'a', 'b', 'c' ] as const;
export type Layout = typeof LAYOUTS[number];

export const BUILDING_BLOCKS = [ 'tasks', 'interactions', 'abilities', 'questions', 'tests', 'changing-existing-code' ] as const;
export type BuildingBlock = typeof BUILDING_BLOCKS[number];

/**
 * The file that holds what each building block needs, as `<skill>/<file>`: the file an agent has to read
 * to have loaded the right skill for a request that needs that building block.
 */
export const FILES_FOR: Record<Exclude<Layout, 'none'>, Record<BuildingBlock, string>> = {
    a: {
        tasks:        'serenity-js-writing-tasks/SKILL.md',
        interactions: 'serenity-js-writing-interactions-and-abilities/SKILL.md',
        abilities:    'serenity-js-writing-interactions-and-abilities/SKILL.md',
        questions:    'serenity-js-writing-questions/SKILL.md',
        tests:        'serenity-js-writing-tests/SKILL.md',
        // A and C, as they're committed, keep "Grow the structure as the project needs it" and "Refactor what's there" in their tasks skill
        'changing-existing-code': 'serenity-js-writing-tasks/SKILL.md',
    },
    b: {
        tasks:        'serenity-js-screenplay/references/tasks.md',
        interactions: 'serenity-js-screenplay/references/interactions-and-abilities.md',
        abilities:    'serenity-js-screenplay/references/interactions-and-abilities.md',
        questions:    'serenity-js-screenplay/references/questions.md',
        tests:        'serenity-js-writing-tests/SKILL.md',
        'changing-existing-code': 'serenity-js-screenplay/references/changing-existing-code.md',
    },
    c: {
        tasks:        'serenity-js-writing-tasks/SKILL.md',
        interactions: 'serenity-js-writing-interactions/SKILL.md',
        abilities:    'serenity-js-writing-abilities/SKILL.md',
        questions:    'serenity-js-writing-questions/SKILL.md',
        tests:        'serenity-js-writing-tests/SKILL.md',
        'changing-existing-code': 'serenity-js-writing-tasks/SKILL.md',
    },
};

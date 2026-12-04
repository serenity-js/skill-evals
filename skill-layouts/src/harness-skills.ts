// This harness's skills: the directories its agents read skills from, as their adapters declare them, the skills/ of
// the packages it packs, and the names of the skills its layouts gave those packages. The command line, and the older
// modules that score runs, compose them here.
import { adapterOf, AGENTS } from './agents/index.ts';
import { PACKAGES } from './project.ts';
import { Blinding } from './shell/blinding.ts';
import { SkillDirectories } from './skill-directories.ts';

/** Where the harness's agents, and the packages it packs, keep skills */
export function harnessSkillDirectories(): SkillDirectories {
    return SkillDirectories.readBy(AGENTS.map(agent => adapterOf(agent)), PACKAGES.map(name => `@serenity-js/${ name }`));
}

/**
 * The names of every skill the layouts gave their packages, in the order the layouts named them: what the reviewer's
 * packets hid, and what the judge's inputs about the recorded rounds hide. The layouts' skills are gone, so the list
 * is kept as it was, until the recorded rounds' conditions record it
 */
const LAYOUTS_SKILLS: readonly string[] = [
    'serenity-js-writing-interactions-and-abilities',
    'serenity-js-writing-questions',
    'serenity-js-writing-tasks',
    'serenity-js-writing-tests',
    'serenity-js-screenplay',
    'serenity-js-screenplay-pattern',
    'serenity-js-writing-abilities',
    'serenity-js-writing-interactions',
];

/** What hides the skills of every layout, in their directories and by their names, from the judge */
export function harnessBlinding(): Blinding {
    return Blinding.of(harnessSkillDirectories(), LAYOUTS_SKILLS);
}

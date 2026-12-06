// This harness's skills: the directories its agents read skills from, as their adapters declare them, and the skills/
// of the packages it packs.
import { adapterOf, AGENTS } from './agents/index.ts';
import { PACKAGES } from './project.ts';
import { SkillDirectories } from './skill-directories.ts';

/** Where the harness's agents, and the packages it packs, keep skills */
export function harnessSkillDirectories(): SkillDirectories {
    return SkillDirectories.readBy(AGENTS.map(agent => adapterOf(agent)), PACKAGES.map(name => `@serenity-js/${ name }`));
}

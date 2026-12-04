// What the judge isn't shown of a run's skills, in its diff and its reply.
import { escaped, type SkillDirectories } from '../skill-directories.ts';

/**
 * What hides a run's skills from the judge, since they'd tell it the condition the run was made in: every path into the
 * skill directories, and every skill's name.
 */
export class Blinding {

    static of(directories: SkillDirectories, skills: readonly string[]): Blinding {
        return new Blinding(directories, skills);
    }

    private readonly directories: SkillDirectories;
    /** A word that starts with a skill's name, such as `serenity-js-screenplay-draft`, or none without skills */
    private readonly names: string | undefined;

    private constructor(directories: SkillDirectories, skills: readonly string[]) {
        this.directories = directories;
        this.names = skills.length > 0 ? `\\b(?:${ skills.map(escaped).join('|') })[\\da-z-]*` : undefined;
    }

    /** `text`, such as a diff or a reply, with `[skill file]` for each path into a skill directory, and `[skill]` for each word that starts with a skill's name */
    blind(text: string): string {
        const withoutPaths = this.directories.withPathsReplaced(text, '[skill file]');
        return this.names === undefined ? withoutPaths : withoutPaths.replace(new RegExp(this.names, 'g'), '[skill]');
    }
}

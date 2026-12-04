// What the judge is given about one change, a run's or a rule's example, as a value: the files of its directory, with
// their contents, and the projects before and after the change, as the directories they're in. JudgeWorkspace writes
// it; nothing here touches the filesystem.
import { createHash, type Hash } from 'node:crypto';

import type { Blinding } from '../shell/blinding.ts';
import type { JudgePrompt } from './judge.ts';
import { Fingerprint, type JudgeIdentity } from './session-store.ts';
import type { StartingProject } from './starting-project.ts';

/** A rule, as the judge reads it: its id, and its README, which says what it asks for and how earlier decisions settled it. */
export interface JudgeRule {
    id: string;
    readme: string;
}

/** A file of the judge's directory, by its path in it. */
export interface BriefFile {
    path: string;
    content: string;
}

const NO_REPLY = '(none: the agent said nothing after its last tool call)';
const NO_EXAMPLE_REQUEST = '(none: there is no request, so score the change against the rules alone)';
const NO_EXAMPLE_REPLY = '(none: there is no reply)';

/** What the judge is given about one change. */
export class JudgeBrief {

    /**
     * The brief of an example of one rule, as a specs directory has it: its request and reply, when it has them, the
     * diff, blinded, and the rule alone, with the projects before and after the change. It has no reference solution.
     */
    static ofExample(
        { request, diff, reply, rule, project }: { request: string | undefined, diff: string, reply: string | undefined, rule: JudgeRule, project: StartingProject },
        blinding: Blinding,
    ): JudgeBrief {
        return new JudgeBrief([
            { path: 'request.md', content: `${ request?.trim() || NO_EXAMPLE_REQUEST }\n` },
            { path: 'change.diff', content: blinding.blind(diff) },
            { path: 'reply.md', content: `${ blinding.blind(reply ?? '').trim() || NO_EXAMPLE_REPLY }\n` },
            { path: `rules/${ rule.id }/README.md`, content: `${ rule.readme.trim() }\n` },
            { path: 'rules.md', content: `# The rules\n\n- [${ rule.id }](rules/${ rule.id }/README.md)\n` },
        ], [ rule.id ], project);
    }

    /**
     * The brief of a change: the request, with the local API server's URLs filled in, the diff and the reply, blinded,
     * every rule, those the request exercises first, and the reference solution's files, by their paths in the project,
     * without the marker of their expected value. Without its project, as for a recorded run whose project can't be
     * rebuilt any more, the judge scores the change from its diff, as the reviewer's packet had it.
     */
    static of(
        { request, diff, reply, rules, exercised, reference, project }: { request: string, diff: string, reply: string, rules: readonly JudgeRule[], exercised: readonly string[], reference: ReadonlyMap<string, string>, project?: StartingProject },
        blinding: Blinding,
    ): JudgeBrief {
        return new JudgeBrief([
            { path: 'request.md', content: `${ request.trim() }\n` },
            { path: 'change.diff', content: blinding.blind(diff) },
            { path: 'reply.md', content: `${ blinding.blind(reply).trim() || NO_REPLY }\n` },
            ...rules.map(rule => ({ path: `rules/${ rule.id }/README.md`, content: `${ rule.readme.trim() }\n` })),
            { path: 'rules.md', content: JudgeBrief.rulesList(rules, exercised) },
            ...[ ...reference ].map(([ file, content ]) => ({ path: `reference/${ file }`, content })),
        ], rules.map(rule => rule.id), project);
    }

    /** rules.md: the rules the request exercises, then the others */
    private static rulesList(rules: readonly JudgeRule[], exercised: readonly string[]): string {
        const listed = (some: readonly JudgeRule[]) => some.map(rule => `- [${ rule.id }](rules/${ rule.id }/README.md)`);
        return [
            '# The rules',
            '',
            '## The rules the request exercises',
            '',
            ...listed(rules.filter(rule => exercised.includes(rule.id))),
            '',
            '## The other rules, which apply wherever the added code is about them',
            '',
            ...listed(rules.filter(rule => ! exercised.includes(rule.id))),
            '',
        ].join('\n');
    }

    private readonly written: readonly BriefFile[];
    /** The IDs of the rules it holds, which the judge scores, in the order rules.md lists them */
    readonly rules: readonly string[];
    private readonly project: StartingProject | undefined;

    private constructor(written: readonly BriefFile[], rules: readonly string[], project: StartingProject | undefined) {
        this.written = written;
        this.rules = rules;
        this.project = project;
    }

    /** Each file of the judge's directory but the projects, with its content */
    files(): readonly BriefFile[] {
        return this.written;
    }

    /** The project as the agent found it, if it could be rebuilt */
    get before(): string | undefined {
        return this.project?.before;
    }

    /** The project as the agent left it, if it could be rebuilt */
    get after(): string | undefined {
        return this.project?.after;
    }

    /** The hashes of the projects before and after the change, if it could be rebuilt */
    get projectHashes(): { readonly before: string, readonly after: string } | undefined {
        return this.project?.hashes;
    }

    hasProject(): boolean {
        return this.project !== undefined;
    }

    /**
     * What a session of `judge`, given `prompt`, on this brief is reused by: the hash of the three, with the rules it
     * holds, so that a session of some rules is never reused for a session of others
     */
    fingerprint(judge: JudgeIdentity, prompt: JudgePrompt): Fingerprint {
        const hash = createHash('sha256').update(JSON.stringify(judge)).update('\0');
        return Fingerprint.of(this.hashed(hash, prompt).digest('hex'));
    }

    /**
     * What `prompt` and this brief give the judge, hashed, without the judge itself: the fingerprint, less the judge's
     * identity, whichever version of the judge's agent is installed. Two briefs hash the same when they have the same
     * prompt, rules and files, and projects whose hashes are the same: hashOf's, of their files' paths and contents
     */
    hash(prompt: JudgePrompt): string {
        return this.hashed(createHash('sha256'), prompt).digest('hex');
    }

    /** The size of the files the judge is given, in bytes, without the projects */
    bytes(): number {
        return this.written.reduce((total, file) => total + Buffer.byteLength(file.content, 'utf8'), 0);
    }

    /** The prompt, the rules, every file and the projects' hashes, as the fingerprint has hashed them all along */
    private hashed(hash: Hash, prompt: JudgePrompt): Hash {
        hash.update(prompt.text).update('\0').update(JSON.stringify(this.rules)).update('\0');
        for (const file of [ ...this.written ].sort((one, other) => one.path.localeCompare(other.path))) {
            hash.update(file.path).update('\0').update(file.content).update('\0');
        }
        return hash.update(this.project ? `before ${ this.project.hashes.before }\0after ${ this.project.hashes.after }` : 'no project');
    }
}

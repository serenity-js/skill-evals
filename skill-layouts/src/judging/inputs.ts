// What a calibration's judge would be given, written without judging: every session it would run, with its brief's
// hash and fingerprint, and every comparison of the reviewer's verdicts those sessions would feed. Two calibrations
// give the judge the same inputs exactly when their briefs' hashes are the same, whichever version of the judge's agent
// is installed, so a change to the harness can be checked against them without spending a session.
import type { JudgeBrief } from './brief.ts';
import type { JudgePrompt } from './judge.ts';
import type { JudgeIdentity, SessionKey } from './session-store.ts';
import type { VerdictName } from './verdict.ts';

/** One session the judge would run, and what it would be given. */
export class SessionInput {

    static of(key: SessionKey, brief: JudgeBrief, { judge, prompt, withoutProject }: { judge: JudgeIdentity, prompt: JudgePrompt, withoutProject?: string }): SessionInput {
        return new SessionInput(key, brief.hash(prompt), brief.fingerprint(judge, prompt).toJSON(), brief.rules, brief.bytes(), brief.projectHashes, withoutProject);
    }

    readonly key: SessionKey;
    /** The hash of what the judge is given, without the judge */
    readonly brief: string;
    /** What the session is reused by: the brief's hash with the judge's identity */
    readonly fingerprint: string;
    readonly rules: readonly string[];
    /** The size of the files the judge is given, without the projects */
    readonly bytes: number;
    readonly project: { readonly before: string, readonly after: string } | undefined;
    /** Why the run is judged from its diff alone, when it is */
    readonly withoutProject: string | undefined;

    private constructor(key: SessionKey, brief: string, fingerprint: string, rules: readonly string[], bytes: number, project: { before: string, after: string } | undefined, withoutProject: string | undefined) {
        this.key = key;
        this.brief = brief;
        this.fingerprint = fingerprint;
        this.rules = rules;
        this.bytes = bytes;
        this.project = project;
        this.withoutProject = withoutProject;
    }

    toJSON(): SessionKey & { brief: string, fingerprint: string, rules: readonly string[], bytes: number, project: { before: string, after: string } | null, withoutProject: string | null } {
        return {
            ...this.key,
            brief: this.brief,
            fingerprint: this.fingerprint,
            rules: this.rules,
            bytes: this.bytes,
            project: this.project ? { before: this.project.before, after: this.project.after } : null,
            withoutProject: this.withoutProject ?? null,
        };
    }
}

/** One of the reviewer's verdicts that the sessions of its run would be compared with. */
export interface ComparisonInput {
    round: string;
    run: string;
    rule: string;
    reviewer: VerdictName;
    heldOut: boolean;
    /** Whether the run is judged from its diff alone */
    withoutProject: boolean;
}

/** Everything a calibration would give the judge, in the order it would judge it. */
export class CalibrationInputs {

    static of(judge: JudgeIdentity, sessions: readonly SessionInput[], comparisons: readonly ComparisonInput[]): CalibrationInputs {
        return new CalibrationInputs(judge, sessions, comparisons);
    }

    readonly judge: JudgeIdentity;
    readonly sessions: readonly SessionInput[];
    readonly comparisons: readonly ComparisonInput[];

    private constructor(judge: JudgeIdentity, sessions: readonly SessionInput[], comparisons: readonly ComparisonInput[]) {
        this.judge = judge;
        this.sessions = sessions;
        this.comparisons = comparisons;
    }

    toJSON(): { judge: JudgeIdentity, sessions: readonly SessionInput[], comparisons: readonly ComparisonInput[] } {
        return { judge: this.judge, sessions: this.sessions, comparisons: this.comparisons };
    }
}

// Calibrating the judge against the reviewer: the judge scores every run the reviewer scored, in the recorded rounds,
// as many times as the protocol says, from what the reviewer had, and the report says, item by item, how often its
// verdicts agree with the reviewer's in review/scores.json. review-guide.md cites runs of those very rounds, so
// agreement is reported on every verdict, and on the held-out ones, which the guide doesn't cite under the item. Until
// an item is calibrated, the judge's verdicts on it don't count anywhere. Given a specs directory, the judge's rules
// are its rules' READMEs, and it judges the examples of the rules it scores too, each on its rule alone. The protocol
// is in the README, under "Calibrating the judge".
import { join } from 'node:path';

import type { Request } from '../requests.ts';
import type { Blinding } from '../shell/blinding.ts';
import { Ballot } from './ballot.ts';
import type { JudgeBrief, JudgeRule } from './brief.ts';
import { Comparison } from './comparison.ts';
import { type ExampleProjects, JudgedExample } from './examples.ts';
import { type Filesystem, writeJsonTo } from './filesystem.ts';
import { CalibrationInputs, type ComparisonInput, SessionInput } from './inputs.ts';
import { type Judge, JudgePrompt, type JudgeSession } from './judge.ts';
import { renderCalibration } from './markdown.ts';
import type { CalibrationProtocol } from './protocol.ts';
import { RecordedRound, type RecordedRounds, type ReviewedRun } from './recorded-round.ts';
import { CalibrationReport, type RunWithoutProject, sessionsSummaryOf } from './report.ts';
import type { ReviewGuide } from './review-guide.ts';
import { type JudgeIdentity, type SessionKey, SessionStore } from './session-store.ts';
import type { FixtureHistory, ProjectBuilder, StartingProject } from './starting-project.ts';
import type { Verdict } from './verdict.ts';
import type { JudgeWorkspace } from './workspace.ts';

/** Where a calibration keeps its sessions and its report, in `<out>/calibration`. */
export class CalibrationFiles {

    readonly directory: string;
    readonly markdown: string;
    readonly json: string;
    /** What a dry run writes: what the judge would be given */
    readonly inputs: string;
    readonly sessions: SessionStore;
    private readonly filesystem: Pick<Filesystem, 'readFile' | 'writeFile' | 'remove'>;

    /** In `<out>/calibration`, which it writes, and its sessions read and write, through `filesystem` */
    constructor(out: string, filesystem: Pick<Filesystem, 'readFile' | 'writeFile' | 'remove'>) {
        this.directory = join(out, 'calibration');
        this.markdown = join(this.directory, 'calibration.md');
        this.json = join(this.directory, 'calibration.json');
        this.inputs = join(this.directory, 'inputs.json');
        this.filesystem = filesystem;
        this.sessions = new SessionStore(this.directory, filesystem);
    }

    /** calibration.json has the report and every comparison it's made from; calibration.md renders the report */
    saveReport(report: CalibrationReport, comparisons: readonly Comparison[], protocol: CalibrationProtocol): void {
        writeJsonTo(this.filesystem, this.json, { ...report, entries: comparisons });
        this.filesystem.writeFile(this.markdown, renderCalibration(report, protocol));
    }

    /** inputs.json has what the judge would be given, session by session, and the comparisons they'd feed */
    saveInputs(inputs: CalibrationInputs): void {
        writeJsonTo(this.filesystem, this.inputs, inputs);
    }
}

/** An example of a rule the judge scores: where it is, its path in the specs directory, and the verdict it must get. */
export interface RuleExample {
    rule: string;
    example: { location: string, path: string, expected: Verdict };
}

/** A specs directory's rules, as a calibration judges them, rather than the checklist's. */
export interface CalibrationSpecs {
    /** Every rule, as the judge reads it, in the order they're judged and reported: the checklist's first, in its order */
    rules: readonly JudgeRule[];
    /** The examples of the rules the judge scores, in the rules' order */
    examples: readonly RuleExample[];
    /** What makes each example into the change the judge is given */
    projects: ExampleProjects;
}

/** An example of a rule, as its sessions are judged: under its key, in scratch, by the judge given the prompt for examples */
interface ExampleBrief {
    rule: string;
    example: RuleExample['example'];
    key: Omit<SessionKey, 'repeat'>;
    /** Where its projects are built, and removed once its sessions are done */
    scratch: string;
    judge: Judge;
    /** Builds its projects in scratch, and gives the judge's brief */
    build: () => JudgeBrief;
}

/** What a Calibration works with. */
export interface CalibrationDependencies {
    judge: Judge;
    identity: JudgeIdentity;
    files: CalibrationFiles;
    guide: ReviewGuide;
    protocol: CalibrationProtocol;
    /** The checklist's item IDs, in its order, and whether a request exercises an item */
    checklist: { items: readonly string[], exercises: (request: string, item: string) => boolean };
    /** The items to judge and report, of the checklist's, or the specs', as --rules names them; every item without them */
    rules?: readonly string[];
    /** The specs directory's rules, which the judge is given instead of the checklist's and the guide's, and their examples */
    specs?: CalibrationSpecs;
    requests: ReadonlyMap<string, Request>;
    /** Reads the recorded rounds, for the checklist's items */
    rounds: RecordedRounds;
    /** A request's reference solution's files, by their paths in the project, without the marker of their expected value */
    references: { filesOf(request: string): ReadonlyMap<string, string> };
    projects: ProjectBuilder;
    fixtures: FixtureHistory;
    /** A clone of the template, with the rounds' commits */
    template: string;
    /** Where the runs' projects are rebuilt */
    work: string;
    /** What removes a run's rebuilt project, once its sessions are done */
    filesystem: Pick<Filesystem, 'remove'>;
    /** Where the judge's directories are written */
    workspace: JudgeWorkspace;
    /** What hides the run's skills in the judge's brief */
    blinding: Blinding;
    log: (message: string) => void;
}

/** One calibration of the judge, over the recorded rounds, and the examples of a specs directory's rules. */
export class Calibration {

    /** The round the sessions of the examples are kept under, in the session store */
    private static readonly examplesRound = 'examples';

    private readonly dependencies: CalibrationDependencies;

    constructor(dependencies: CalibrationDependencies) {
        this.dependencies = dependencies;
    }

    /** Judges every reviewed run of the rounds, resuming from the sessions done before, and saves the report. */
    async run(roundDirectories: readonly string[]): Promise<CalibrationReport> {
        const { protocol, files, identity, log } = this.dependencies;
        this.checkRoundNames(roundDirectories);
        const comparisons: Comparison[] = [];
        const sessions: JudgeSession[] = [];
        const withoutProject: RunWithoutProject[] = [];
        for (const directory of roundDirectories) {
            const round = this.dependencies.rounds.read(directory);
            // a run the reviewer scored on none of the rules judged has nothing to compare, so it isn't judged
            const reviewed = round.reviewedRuns.filter(run => this.judged.some(rule => run.verdicts.has(rule)));
            log(`${ round.name }: ${ reviewed.length } reviewed runs`);
            for (const run of reviewed) {
                const judged = await this.judgeRun(round, run, withoutProject);
                sessions.push(...judged.sessions);
                comparisons.push(...judged.comparisons);
            }
        }
        const examples = await this.judgeExamples(sessions);
        const judged = this.judged;
        const report = CalibrationReport.of(comparisons, {
            items: judged,
            rules: { all: judged.length === this.rules.length, judged },
            protocol,
            judge: identity,
            sessions: sessionsSummaryOf(sessions),
            withoutProject,
            ...(examples ? { examples } : {}),
        });
        files.saveReport(report, comparisons, protocol);
        return report;
    }

    /**
     * What every session would be given, written to inputs.json, without starting the judge: each reviewed run's
     * sessions, and each example's, as run() would judge them, with the comparisons of the reviewer's verdicts they'd
     * feed. It reads the rounds and rebuilds the projects as run() does, and removes them again.
     */
    async inputs(roundDirectories: readonly string[]): Promise<CalibrationInputs> {
        const { protocol, files, identity, log } = this.dependencies;
        this.checkRoundNames(roundDirectories);
        const sessions: SessionInput[] = [];
        const comparisons: ComparisonInput[] = [];
        for (const directory of roundDirectories) {
            const round = this.dependencies.rounds.read(directory);
            // a run the reviewer scored on none of the rules judged has nothing to compare, so it isn't judged
            const reviewed = round.reviewedRuns.filter(run => this.judged.some(rule => run.verdicts.has(rule)));
            log(`${ round.name }: ${ reviewed.length } reviewed runs`);
            for (const run of reviewed) {
                const withoutProject: RunWithoutProject[] = [];
                const { brief, judge, scratch, hasProject } = this.briefOfRun(round, run, withoutProject);
                try {
                    for (let repeat = 1; repeat <= protocol.sessionsPerRun; repeat++) {
                        sessions.push(SessionInput.of({ round: round.name, run: run.id, repeat }, brief, { judge: identity, prompt: judge.prompt, withoutProject: withoutProject[0]?.reason }));
                    }
                }
                finally {
                    this.dependencies.filesystem.remove(scratch);
                }
                comparisons.push(...this.reviewedVerdicts(run).map(({ item, reviewer, heldOut }) => ({
                    round: round.name, run: run.id, rule: item, reviewer: reviewer.name, heldOut, withoutProject: ! hasProject,
                })));
            }
        }
        for (const { key, build, judge, scratch } of this.exampleBriefs()) {
            const brief = build();
            try {
                for (let repeat = 1; repeat <= protocol.sessionsPerRun; repeat++) {
                    sessions.push(SessionInput.of({ ...key, repeat }, brief, { judge: identity, prompt: judge.prompt }));
                }
            }
            finally {
                this.dependencies.filesystem.remove(scratch);
            }
        }
        const inputs = CalibrationInputs.of(identity, sessions, comparisons);
        files.saveInputs(inputs);
        return inputs;
    }

    /** Refuses two rounds of one name, in any case, and a round named as the examples' sessions are kept */
    private checkRoundNames(roundDirectories: readonly string[]): void {
        // in any case: a filesystem that ignores it, as macOS's does by default, keeps both in one directory
        const names = roundDirectories.map(directory => RecordedRound.nameOf(directory));
        const repeated = names.findIndex((name, index) => names.findIndex(other => other.toLowerCase() === name.toLowerCase()) !== index);
        if (repeated !== -1) {
            const first = names.findIndex(other => other.toLowerCase() === names[repeated].toLowerCase());
            throw new Error(`two rounds are named ${ names[repeated] }, ${ roundDirectories[first] } and ${ roundDirectories[repeated] }: give each round's results a directory of its own name, whatever its case`);
        }
        const namedExamples = roundDirectories.find(directory => RecordedRound.nameOf(directory).toLowerCase() === Calibration.examplesRound);
        if (namedExamples !== undefined) {
            throw new Error(`a round is named ${ Calibration.examplesRound }, which the sessions of the rules' examples are kept under: give ${ namedExamples } a directory of another name`);
        }
    }

    /** The rules it may judge: the specs', or the checklist's items, in the order they're reported */
    private get rules(): readonly string[] {
        const { checklist, specs } = this.dependencies;
        return specs ? specs.rules.map(rule => rule.id) : checklist.items;
    }

    /** The items it judges and reports, in the order of the rules */
    private get judged(): readonly string[] {
        const { rules } = this.dependencies;
        return rules ? this.rules.filter(item => rules.includes(item)) : this.rules;
    }

    /** The rules the judge reads, of those judged: the specs' READMEs, or the checklist's items with the guide's sections */
    private get judgeRules(): readonly JudgeRule[] {
        const { guide, specs } = this.dependencies;
        return (specs?.rules ?? guide.rules).filter(rule => this.judged.includes(rule.id));
    }

    /**
     * Each example of the rules judged, as many times as the protocol says, on its rule alone, adding the sessions to
     * `sessions`; undefined without a specs directory, which has them
     */
    private async judgeExamples(sessions: JudgeSession[]): Promise<JudgedExample[] | undefined> {
        if (! this.dependencies.specs) {
            return undefined;
        }
        const { protocol, filesystem } = this.dependencies;
        const judged: JudgedExample[] = [];
        for (const { rule, example, key, scratch, judge, build } of this.exampleBriefs()) {
            const brief = build();
            const ofExample: JudgeSession[] = [];
            try {
                for (let repeat = 1; repeat <= protocol.sessionsPerRun; repeat++) {
                    ofExample.push(await this.session({ ...key, repeat }, judge, brief));
                }
            }
            finally {
                // whatever the session did, the example's projects go: a stopped calibration resumes from its sessions
                filesystem.remove(scratch);
            }
            sessions.push(...ofExample);
            judged.push(JudgedExample.of({ rule, path: example.path, expected: example.expected, ballot: Ballot.of(ofExample.map(session => session.verdictOn(rule))) }));
        }
        return judged;
    }

    /** Each example of the rules judged, as its sessions are judged; none without a specs directory */
    private exampleBriefs(): ExampleBrief[] {
        const { specs, judge, work, blinding, log } = this.dependencies;
        if (! specs) {
            return [];
        }
        const rules = this.judgeRules;
        const examples = specs.examples.filter(({ rule }) => this.judged.includes(rule));
        log(`examples: ${ examples.length } of the rules the judge scores`);
        const judgeOfExamples = judge.withPrompt(JudgePrompt.forExample());
        return examples.map(({ rule, example }) => {
            // as rules/<rule>/<verdict>/<example>, which no run's ID can be
            const run = example.path.replace(/^rules\//, '');
            const scratch = join(work, 'calibration', 'examples', run);
            return {
                rule,
                example,
                key: { round: Calibration.examplesRound, run },
                scratch,
                judge: judgeOfExamples,
                build: () => specs.projects.build(scratch, example).brief(rules.find(each => each.id === rule)!, blinding),
            };
        });
    }

    /** A reviewed run's sessions, and the reviewer's verdicts on the rules judged against them */
    private async judgeRun(round: RecordedRound, run: ReviewedRun, withoutProject: RunWithoutProject[]): Promise<{ sessions: JudgeSession[], comparisons: Comparison[] }> {
        const { protocol } = this.dependencies;
        const { brief, judge, scratch, hasProject } = this.briefOfRun(round, run, withoutProject);
        const sessions: JudgeSession[] = [];
        for (let repeat = 1; repeat <= protocol.sessionsPerRun; repeat++) {
            sessions.push(await this.session({ round: round.name, run: run.id, repeat }, judge, brief));
        }
        this.dependencies.filesystem.remove(scratch);
        return {
            sessions,
            comparisons: this.reviewedVerdicts(run).map(({ item, reviewer, heldOut }) => Comparison.of({
                round: round.name,
                run: run.id,
                item,
                reviewer,
                heldOut,
                withoutProject: ! hasProject,
                ballot: Ballot.of(sessions.map(session => session.verdictOn(item))),
            })),
        };
    }

    /**
     * What a reviewed run's sessions are given: its brief, with its project rebuilt in `scratch` when it can be, and
     * the judge, given the prompt for a diff alone when it can't, which `withoutProject` then lists
     */
    private briefOfRun(round: RecordedRound, run: ReviewedRun, withoutProject: RunWithoutProject[]): { brief: JudgeBrief, judge: Judge, scratch: string, hasProject: boolean } {
        const { requests, references, checklist, judge, work, blinding } = this.dependencies;
        const request = requests.get(run.run.request);
        if (! request) {
            throw new Error(`run ${ run.id }, in ${ round.name }, is of ${ run.run.request }, which requests.json doesn't have`);
        }
        const scratch = join(work, 'calibration', round.name, run.id);
        const project = this.startingProject(round, run, request, scratch, withoutProject);
        const brief = run.brief({ rules: this.judgeRules, request, port: round.port, project, exercises: checklist.exercises, reference: references.filesOf(request.id), blinding });
        return { brief, judge: project ? judge : judge.withPrompt(JudgePrompt.forDiffAlone()), scratch, hasProject: project !== undefined };
    }

    /** The reviewer's verdicts on the rules judged, in the order of the rounds' items, each held out unless the guide cites the run under it */
    private reviewedVerdicts(run: ReviewedRun): Array<{ item: string, reviewer: Verdict, heldOut: boolean }> {
        const { guide } = this.dependencies;
        return [ ...run.verdicts ].filter(([ item ]) => this.judged.includes(item)).map(([ item, reviewer ]) => ({ item, reviewer, heldOut: ! guide.cites(run.id, item) }));
    }

    /** The run's project, rebuilt, or undefined when its diff applies to no version of it, which the report lists */
    private startingProject(round: RecordedRound, run: ReviewedRun, request: Request, scratch: string, withoutProject: RunWithoutProject[]): StartingProject | undefined {
        const { projects, fixtures, template, log } = this.dependencies;
        try {
            return projects.build(scratch, { template, commit: round.templateCommit, versions: fixtures.versionsOf(request.fixture), diff: run.diff });
        }
        catch (error) {
            withoutProject.push({ round: round.name, run: run.id, reason: (error as Error).message });
            log(`${ round.name } ${ run.id }: judged from its diff alone: ${ (error as Error).message }`);
            return undefined;
        }
    }

    /** A session of the judge on the brief: the saved one, when its fingerprint still matches, or a new one */
    private async session(key: SessionKey, judge: Judge, brief: JudgeBrief): Promise<JudgeSession> {
        const { files, identity, workspace, log } = this.dependencies;
        const fingerprint = brief.fingerprint(identity, judge.prompt);
        const label = `${ key.round } ${ key.run } #${ key.repeat }`;
        const saved = files.sessions.find(key, fingerprint);
        if (saved) {
            log(`${ label }: done before`);
            return saved;
        }
        files.sessions.clear(key);
        const directory = workspace.prepare(brief);
        const session = await judge.judge(directory, brief.rules, files.sessions.output(key));
        directory.remove();
        files.sessions.save(key, fingerprint, identity, session);
        log(`${ label }: ${ session.verdicts ? 'judged' : `no verdicts: ${ session.problems.join('; ') }` }`);
        return session;
    }
}

// The migration check, from requests.json, fixtures/ and conventions.ts to a specs directory. It runs no agent, and
// neither tsc nor npm test. It compares, case by case, the starting project the harness builds from requests.json and
// fixtures/ with the one a specs directory's project.json and fixture/ describe; run by run, the verdicts
// conventions.ts's patterns give the recorded rounds' runs with those the specs' pattern rules give, on the same working
// copy and the same added lines; and the skill reads of each run's stream, parsed again, with those its result.json
// recorded. It knows nothing of any specs directory: a case's name is its request's ID, and a rule's name is its
// checklist item's ID. It's temporary: it goes once the runs read a specs directory.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import type { ApiServerUrls } from './api-server.ts';
import { urlsOf } from './api-server.ts';
import type { CaseProjects } from './case-references.ts';
import type { ChangedFile, Check, ProjectFiles } from './conventions.ts';
import { isGitEntry } from './git.ts';
import type { Filesystem } from './judging/filesystem.ts';
import { RecordedRound } from './judging/recorded-round.ts';
import type { Commands } from './judging/starting-project.ts';
import type { Request } from './requests.ts';
import { Results } from './results.ts';
import type { Agent, PlannedRun } from './review.ts';
import { Change } from './rules.ts';
import type { Project, Specs } from './specs.ts';
import { isSafeName } from './working-copy-paths.ts';

/**
 * The hashes of a directory's files, by their paths in it, with `/` between directories. It throws at a .git, which
 * neither the template's archive nor a valid specs directory has, so one is a project built from something else.
 */
export function fileHashesIn(directory: string): ReadonlyMap<string, string> {
    const hashes = new Map<string, string>();
    const walk = (location: string): void => {
        for (const entry of readdirSync(location, { withFileTypes: true })) {
            if (isGitEntry(entry.name)) {
                throw new Error(`${ join(location, entry.name) } is a .git, which neither the template's archive nor a valid specs directory gives a project`);
            }
            const path = join(location, entry.name);
            const relative_ = relative(directory, path).split(sep).join('/');
            // a link is hashed by its target, not followed, so two trees that differ only in a link's target differ here
            if (entry.isSymbolicLink()) {
                hashes.set(relative_, `link:${ readlinkSync(path) }`);
            }
            else if (entry.isDirectory()) {
                walk(path);
            }
            else if (entry.isFile()) {
                // the mode too, so a file that's executable on one side and not the other is a difference
                const mode = (lstatSync(path).mode & 0o777).toString(8);
                hashes.set(relative_, `${ mode }:${ createHash('sha256').update(readFileSync(path)).digest('hex') }`);
            }
        }
    };
    walk(directory);
    return new Map([ ...hashes ].sort(([ one ], [ other ]) => one.localeCompare(other)));
}

/** The starting projects of the requests, as the harness builds them today, and of the specs' cases. */
export class StartingProjects {

    private readonly commands: Commands;
    private readonly template: string;
    private readonly commit: string;
    private readonly fixtures: string;
    private readonly cases: CaseProjects;
    private readonly pointAtLocalApi: (directory: string, urls: ApiServerUrls) => void;
    private readonly filesystem: Pick<Filesystem, 'copy' | 'makeDirectory' | 'remove'>;

    /**
     * From `template`, a clone of the template; `commit`, config.json's commit of it; `fixtures`, the directory of the
     * requests' fixtures; and how the harness points a project at the local API server today
     */
    constructor({ commands, template, commit, fixtures, cases, pointAtLocalApi, filesystem }: {
        commands: Commands,
        template: string,
        commit: string,
        fixtures: string,
        cases: CaseProjects,
        pointAtLocalApi: (directory: string, urls: ApiServerUrls) => void,
        filesystem: Pick<Filesystem, 'copy' | 'makeDirectory' | 'remove'>,
    }) {
        this.commands = commands;
        this.template = template;
        this.commit = commit;
        this.fixtures = fixtures;
        this.cases = cases;
        this.pointAtLocalApi = pointAtLocalApi;
        this.filesystem = filesystem;
    }

    /** The request's project, in `directory`, as the harness starts a run today: the template at config.json's commit, the request's fixture, and the test script pointed at the local API server */
    ofRequest(directory: string, request: Request, urls: ApiServerUrls): void {
        this.extract(directory, this.commit);
        if (request.fixture) {
            this.filesystem.copy(join(this.fixtures, request.fixture), directory);
        }
        this.pointAtLocalApi(directory, urls);
    }

    /** The case's project, in `directory`, as the specs describe it: the template at the project's commit, its fixture/, and its replacements */
    ofCase(directory: string, project: Project, urls: ApiServerUrls): void {
        this.extract(directory, project.definition.template.commit);
        this.cases.layOver(this.cases.at(directory), project, urls);
    }

    private extract(directory: string, commit: string): void {
        const { runBuffer } = this.commands;
        this.filesystem.remove(directory);
        this.filesystem.makeDirectory(directory);
        runBuffer('tar', [ '-x', '-C', directory ], { input: runBuffer('git', [ 'archive', commit ], { cwd: this.template, maxBuffer: 256 * 1024 * 1024 }) });
    }
}

/** How a case's starting project, from the specs, compares with its request's, as the harness builds it today. */
export class ProjectComparison {

    static of(name: string, differences: readonly string[]): ProjectComparison {
        return new ProjectComparison(name, differences);
    }

    readonly name: string;
    /** Each file that's in one project only, or differs, and each of the project's paths that isn't today's */
    readonly differences: readonly string[];

    private constructor(name: string, differences: readonly string[]) {
        this.name = name;
        this.differences = differences;
    }

    isSame(): boolean {
        return this.differences.length === 0;
    }

    toJSON(): { case: string, differences: readonly string[] } {
        return { case: this.name, differences: this.differences };
    }
}

/** A rule's verdict on one run, from conventions.ts's patterns and from the specs', which differ. */
export interface VerdictDifference {
    rule: string;
    conventions: string;
    specs: string;
    /** Each side's evidence, as `<file>:<line>: <code>` */
    evidence: { conventions: readonly string[], specs: readonly string[] };
}

/** A rule whose verdict the run recorded differs from the one conventions.ts gives it now: a difference from before the migration. */
export interface EarlierDifference {
    rule: string;
    recorded: string;
    today: string;
}

/** A run's skill reads, as its result.json recorded them and as its stream gives them, parsed again, as `<skill>/<file>` */
export interface SkillReads {
    recorded: readonly string[];
    reparsed: readonly string[];
}

/** One recorded run, replayed: its pattern verdicts compared, unless its diff doesn't apply, and its skill reads compared, unless it has no stream. */
export class RunReplay {

    static of({ round, run, rules, differences, earlier, incomparable, skillReads, noStream }: {
        round: string,
        run: PlannedRun,
        rules?: number,
        differences?: readonly VerdictDifference[],
        earlier?: readonly EarlierDifference[],
        incomparable?: string,
        skillReads?: SkillReads,
        noStream?: string,
    }): RunReplay {
        return new RunReplay(round, run, rules ?? 0, differences ?? [], earlier ?? [], incomparable, skillReads, noStream);
    }

    readonly round: string;
    readonly run: PlannedRun;
    /** How many rules were compared */
    readonly rules: number;
    readonly differences: readonly VerdictDifference[];
    readonly earlier: readonly EarlierDifference[];
    /** Why its pattern verdicts can't be compared, such as a diff that applies to no version of its project */
    readonly incomparable: string | undefined;
    readonly skillReads: SkillReads | undefined;
    /** Why its skill reads can't be compared */
    readonly noStream: string | undefined;

    private constructor(
        round: string,
        run: PlannedRun,
        rules: number,
        differences: readonly VerdictDifference[],
        earlier: readonly EarlierDifference[],
        incomparable: string | undefined,
        skillReads: SkillReads | undefined,
        noStream: string | undefined,
    ) {
        this.round = round;
        this.run = run;
        this.rules = rules;
        this.differences = differences;
        this.earlier = earlier;
        this.incomparable = incomparable;
        this.skillReads = skillReads;
        this.noStream = noStream;
    }

    get id(): string {
        return this.run.id;
    }

    isComparable(): boolean {
        return this.incomparable === undefined;
    }

    /** Whether the reparsed stream reads the same skill files as the record says; undefined without a stream */
    skillReadsMatch(): boolean | undefined {
        return this.skillReads && this.skillReads.recorded.join('\n') === this.skillReads.reparsed.join('\n');
    }

    /** Whether nothing differs: the verdicts it could compare, and its skill reads, if it has a stream */
    agrees(): boolean {
        return this.differences.length === 0 && this.skillReadsMatch() !== false;
    }

    toJSON(): object {
        return {
            round: this.round,
            run: this.run.id,
            request: this.run.request,
            agent: this.run.agent,
            ...(this.incomparable === undefined ? { rules: this.rules, differences: this.differences, earlier: this.earlier } : { incomparable: this.incomparable }),
            ...(this.skillReads ? { skillReads: { ...this.skillReads, match: this.skillReadsMatch() } } : { noStream: this.noStream }),
        };
    }
}

const plural = (count: number, noun: string) => `${ count } ${ noun }${ count === 1 ? '' : 's' }`;

/** What the migration check found: the starting projects, then every run of every round. */
export class ReplayReport {

    static of(projects: readonly ProjectComparison[], runs: readonly RunReplay[], unmatched: readonly string[], coverage: readonly string[] = []): ReplayReport {
        return new ReplayReport(projects, runs, unmatched, coverage);
    }

    readonly projects: readonly ProjectComparison[];
    readonly runs: readonly RunReplay[];
    /** The requests without a case, and the cases without a request */
    readonly unmatched: readonly string[];
    /** The pattern-scored checklist items the specs don't cover with a pattern rule, so their verdicts aren't compared */
    readonly coverage: readonly string[];

    private constructor(projects: readonly ProjectComparison[], runs: readonly RunReplay[], unmatched: readonly string[], coverage: readonly string[]) {
        this.projects = projects;
        this.runs = runs;
        this.unmatched = unmatched;
        this.coverage = coverage;
    }

    /** It passes when the pattern items are covered, every case has its request, every starting project matches, and every run agrees on what it could compare */
    passes(): boolean {
        return this.coverage.length === 0 && this.unmatched.length === 0 && this.projects.every(project => project.isSame()) && this.runs.every(run => run.agrees());
    }

    get rounds(): readonly string[] {
        return [ ...new Set(this.runs.map(run => run.round)) ];
    }

    /** One line: whether it passed, and what differs */
    summary(): string {
        const projects = this.projects.filter(project => ! project.isSame()).length;
        const verdicts = this.runs.filter(run => run.differences.length > 0).length;
        const incomparable = this.runs.filter(run => ! run.isComparable()).length;
        return [
            this.passes() ? 'passes' : 'fails',
            `: ${ plural(this.projects.length - projects, 'starting project') } of ${ this.projects.length } match`,
            `, ${ plural(this.runs.length - incomparable - verdicts, 'run') } of ${ this.runs.length - incomparable } comparable get the same pattern verdicts`,
            `, ${ this.runs.filter(run => run.skillReadsMatch() === true).length } of ${ this.runs.filter(run => run.skillReads).length } streams read the same skill files`,
            incomparable > 0 ? `; ${ plural(incomparable, 'run') }' verdicts can't be compared` : '',
            this.unmatched.length > 0 ? `; ${ plural(this.unmatched.length, 'case or request') } without the other` : '',
            this.coverage.length > 0 ? `; ${ plural(this.coverage.length, 'pattern item') } the specs don't cover` : '',
        ].join('');
    }

    toJSON(): object {
        return { passes: this.passes(), coverage: this.coverage, unmatched: this.unmatched, projects: this.projects, runs: this.runs };
    }

    toMarkdown(): string {
        const verdictsOf = (run: RunReplay) => ! run.isComparable()
            ? "can't be compared"
            : (run.differences.length === 0 ? `same on ${ plural(run.rules, 'rule') }` : `${ run.differences.length } of ${ plural(run.rules, 'rule') } differ`);
        const readsOf = (run: RunReplay) => ({ true: 'same', false: 'differ', undefined: 'no stream' })[String(run.skillReadsMatch()) as 'true' | 'false' | 'undefined'];
        const listed = (lines: readonly string[]) => lines.length === 0 ? [ 'None.' ] : lines.map(line => `- ${ line }`);
        return [
            '# The migration check',
            '',
            `It ${ this.summary() }.`,
            '',
            '## Pattern coverage',
            '',
            ...listed(this.coverage),
            '',
            '## Starting projects',
            '',
            '| Case | Starting project |',
            '|---|---|',
            ...this.projects.map(project => `| ${ project.name } | ${ project.isSame() ? 'same' : `${ plural(project.differences.length, 'difference') }` } |`),
            '',
            ...listed([
                ...this.unmatched,
                ...this.projects.flatMap(project => project.differences.map(difference => `${ project.name }: ${ difference }`)),
            ]),
            '',
            ...this.rounds.flatMap(round => {
                const runs = this.runs.filter(run => run.round === round);
                return [
                    `## ${ round }`,
                    '',
                    '| Run | Request | Pattern verdicts | Skill reads |',
                    '|---|---|---|---|',
                    ...runs.map(run => `| ${ run.id } | ${ run.run.request } | ${ verdictsOf(run) } | ${ readsOf(run) } |`),
                    '',
                    '### Differences',
                    '',
                    ...listed([
                        ...runs.flatMap(run => run.differences.map(({ rule, conventions, specs, evidence }) =>
                            `${ run.id }, ${ rule }: conventions.ts says ${ conventions }${ evidence.conventions.length > 0 ? `, from ${ evidence.conventions.join(', ') }` : '' }; the specs say ${ specs }${ evidence.specs.length > 0 ? `, from ${ evidence.specs.join(', ') }` : '' }`)),
                        ...runs.filter(run => run.skillReadsMatch() === false).map(run =>
                            `${ run.id }, skill reads: recorded ${ run.skillReads!.recorded.join(', ') || 'none' }; reparsed ${ run.skillReads!.reparsed.join(', ') || 'none' }`),
                    ]),
                    '',
                    "### Runs whose verdicts can't be compared",
                    '',
                    ...listed(runs.filter(run => ! run.isComparable()).map(run => `${ run.id } (${ run.run.request }): ${ run.incomparable }`)),
                    '',
                    '### Differences from before the migration',
                    '',
                    'Between the verdicts the run recorded and those conventions.ts gives it now, which the migration check doesn\'t count.',
                    '',
                    ...listed(runs.flatMap(run => run.earlier.map(({ rule, recorded, today }) => `${ run.id }, ${ rule }: recorded ${ recorded }, today ${ today }`))),
                    '',
                    ...(runs.some(run => run.noStream) ? [ '### Runs without a stream', '', ...listed(runs.filter(run => run.noStream).map(run => `${ run.id }: ${ run.noStream }`)), '' ] : []),
                ];
            }),
        ].join('\n');
    }
}

/** A run's working copy, rebuilt: the files its diff added lines to, as it left them, and the project's files before and after it. */
export interface RebuiltWorkingCopy {
    files: ChangedFile[];
    project: ProjectFiles;
}

/**
 * What rebuilding a run's working copy gives: the copy, or the reason its saved diff doesn't apply to its project,
 * which is the run's own history and leaves it incomparable. Every other failure of a rebuild is the harness's to stop
 * for, so it's thrown rather than returned: a check that couldn't rebuild anything would otherwise report that it
 * passes, with every run listed as incomparable.
 */
export type WorkingCopyRebuild =
    | { copy: RebuiltWorkingCopy, diffDidNotApply?: undefined }
    | { diffDidNotApply: string, copy?: undefined };

/** What a Replay works with. */
export interface ReplayDependencies {
    specs: Specs;
    /** requests.json's requests, held back or not, by ID */
    requests: ReadonlyMap<string, Request>;
    startingProjects: Pick<StartingProjects, 'ofRequest' | 'ofCase'>;
    fileHashes: (directory: string) => ReadonlyMap<string, string>;
    /**
     * Rebuilds a run's working copy in `directory`, as --rescore-checks does. It gives the reason when the run's saved
     * diff doesn't apply, and throws for anything else that stops the rebuild
     */
    workingCopy: (directory: string, project: { commit: string, fixture: string | undefined }, diff: string) => WorkingCopyRebuild;
    /** conventions.ts's verdicts */
    conventions: (files: ChangedFile[], project: ProjectFiles) => Check[];
    /**
     * The checklist items conventions.ts scores with patterns, and whether the specs are expected to score each with
     * the judge instead. The migration compares the pattern ones against the specs' pattern rules, and fails when one
     * has no pattern rule in the specs, or is dropped, so a lost check can't pass unnoticed.
     */
    patternItems: ReadonlyArray<{ id: string, judge: boolean }>;
    /** The skill files a stream reads, as `<skill>/<file>` */
    skillReadsOf: (agent: Agent, stream: string, timedOut: boolean) => readonly string[];
    /** The directories the projects' code uses today, and the paths left out of a run's diff for being the project's, rather than the harness's */
    today: { directories: Readonly<Record<string, string>>, ignored: readonly string[] };
    /** The local API server's port, the same for both starting projects */
    port: number;
    /** Where the projects and the working copies are built */
    work: string;
    filesystem: Pick<Filesystem, 'remove'>;
    log: (message: string) => void;
}

/** The migration check, over the recorded rounds and a specs directory. */
export class Replay {

    private readonly dependencies: ReplayDependencies;

    constructor(dependencies: ReplayDependencies) {
        this.dependencies = dependencies;
    }

    run(roundDirectories: readonly string[]): ReplayReport {
        const { specs, requests } = this.dependencies;
        // a round's name is a section of the report and a directory the runs are rebuilt in, so two of a name would
        // merge in one and share the other
        const names = roundDirectories.map(directory => RecordedRound.nameOf(directory));
        const repeated = names.find((name, index) => names.indexOf(name) !== index);
        if (repeated !== undefined) {
            throw new Error(`two rounds are named ${ repeated }: give each round's results a directory of its own name`);
        }
        const unsafe = names.find(name => ! isSafeName(name));
        if (unsafe !== undefined) {
            throw new Error(`a round is named ${ JSON.stringify(unsafe) }, which isn't a name of its own: give its results a directory of its own name`);
        }
        const coverage = this.patternCoverageProblems();
        const unmatched = [
            ...[ ...requests.keys() ].filter(id => ! specs.cases.has(id)).map(id => `request ${ id } has no case`),
            ...[ ...specs.cases.keys() ].filter(name => ! requests.has(name)).map(name => `case ${ name } has no request`),
        ];
        const projects = [ ...specs.cases.values() ].filter(found => requests.has(found.name)).map(found => this.compareProjects(found.name, specs.projects.get(found.definition.project)!));
        const runs = roundDirectories.flatMap(directory => this.replayRound(directory));
        return ReplayReport.of(projects, runs, unmatched, coverage);
    }

    /**
     * The pattern-scored checklist items the specs don't cover as the migration expects, so a check could be lost
     * unnoticed: a pattern item with no rule in the specs, or one the specs make a judge rule when it should stay a
     * pattern, or one the specs make a pattern when the migration scores it with the judge.
     */
    private patternCoverageProblems(): string[] {
        const { specs, patternItems } = this.dependencies;
        return patternItems.flatMap(({ id, judge }) => {
            const rule = specs.rules.get(id);
            if (! rule) {
                return [ `${ id } is scored by conventions.ts's patterns, but the specs have no rule for it` ];
            }
            if (judge) {
                return rule.patterns ? [ `${ id } is a pattern rule in the specs, but the migration scores it with the judge, so there's no pattern verdict to compare` ] : [];
            }
            return rule.patterns ? [] : [ `${ id } is scored by conventions.ts's patterns, but the specs make it a judge rule, so its verdicts aren't compared` ];
        });
    }

    /**
     * A case's two starting projects, compared. Unlike a run, a project it can't build is a difference rather than a
     * stop: the specs name the project, so failing to build one is something the specs got wrong, which is what this
     * check is for. `name` needs no check as a path: it's a directory of the specs' `cases/`, which readdirSync gives,
     * and which Replay.run has matched against a request's id.
     */
    private compareProjects(name: string, project: Project): ProjectComparison {
        const { requests, startingProjects, fileHashes, port, work, filesystem, today, log } = this.dependencies;
        const urls = urlsOf(port);
        const directory = join(work, 'replay', 'projects', name);
        const old = join(directory, 'requests');
        const specs = join(directory, 'specs');
        const differences: string[] = [];
        try {
            startingProjects.ofRequest(old, requests.get(name)!, urls);
            startingProjects.ofCase(specs, project, urls);
            const one = fileHashes(old);
            const other = fileHashes(specs);
            differences.push(
                ...[ ...one.keys() ].filter(path => ! other.has(path)).map(path => `${ path } is only in the request's project`),
                ...[ ...other.keys() ].filter(path => ! one.has(path)).map(path => `${ path } is only in the case's project`),
                ...[ ...one ].filter(([ path, hash ]) => other.has(path) && other.get(path) !== hash).map(([ path ]) => `${ path } differs`),
            );
        }
        catch (error) {
            differences.push(`its projects can't be built: ${ (error as Error).message }`);
        }
        finally {
            filesystem.remove(directory);
        }
        differences.push(...this.pathDifferences(project, today));
        log(`${ name }: ${ differences.length === 0 ? 'the same starting project' : plural(differences.length, 'difference') }`);
        return ProjectComparison.of(name, differences);
    }

    /** The project's directories and ignored paths, which must be today's */
    private pathDifferences(project: Project, today: ReplayDependencies['today']): string[] {
        const shown = `${ project.shown }/project.json`;
        const sorted = (record: Readonly<Record<string, string>>) => JSON.stringify(Object.fromEntries(Object.entries(record).sort(([ one ], [ other ]) => one.localeCompare(other))));
        const directories = project.definition.directories ?? {};
        const withSlash = (path: string) => path.endsWith('/') ? path : `${ path }/`;
        const paths = [ ...new Set([ ...(project.definition.ignored ?? []), ...Object.values(directories) ].map(withSlash)) ].sort();
        const todays = [ ...new Set(today.ignored.map(withSlash)) ].sort();
        return [
            ...(sorted(directories) === sorted(today.directories) ? [] : [ `${ shown }: directories are ${ sorted(directories) }, not today's ${ sorted(today.directories) }` ]),
            ...(paths.join() === todays.join() ? [] : [ `${ shown }: ignored and directories leave out ${ paths.join(', ') || 'nothing' } from a run's diff, not today's ${ todays.join(', ') }` ]),
        ];
    }

    private replayRound(directory: string): RunReplay[] {
        const { log } = this.dependencies;
        const name = RecordedRound.nameOf(directory);
        const results = new Results(directory);
        const commit = results.conditions()?.shared?.template?.commit;
        if (! commit) {
            throw new Error(`${ name }'s conditions.json doesn't record the template's commit, which the runs started from`);
        }
        // a run's id names the directory it's rebuilt and deleted in; records.ts refuses an id that isn't a name of its
        // own, so a crafted mapping.json can't carry a path that escapes <work> into a recursive delete
        const planned = results.plan();
        if (planned.length === 0) {
            throw new Error(`${ name }'s mapping.json plans no runs`);
        }
        // a planned run without a result never ran, which is ordinary for a round stopped part way, or run with
        // --agent; a round where none of them ran has nothing to compare, and would otherwise pass having done nothing
        const withResults = planned.filter(run => results.hasResult(run.id));
        if (withResults.length === 0) {
            throw new Error(`no run of ${ name } has a result.json, so the round was never compared`);
        }
        const runs = withResults.map(run => this.replayRun(name, results, run, commit));
        log(`${ name }: ${ plural(runs.length, 'run') } replayed, ${ runs.filter(run => ! run.agrees()).length } with differences, ${ runs.filter(run => ! run.isComparable()).length } whose verdicts can't be compared`);
        return runs;
    }

    private replayRun(round: string, results: Results, run: PlannedRun, commit: string): RunReplay {
        const { requests, skillReadsOf } = this.dependencies;
        const record = results.result(run.id);
        const files = results.run(run.id);
        const stream = files.read('stream');
        const skillReads = stream === undefined
            ? { noStream: 'it has no stream.jsonl' }
            : { skillReads: { recorded: [ ...new Set(record.skillReads.map(read => read.file)) ].sort(), reparsed: [ ...new Set(skillReadsOf(run.agent, stream, record.timedOut)) ].sort() } };
        const request = requests.get(run.request);
        const diff = files.read('diff');
        // only a diff that doesn't apply leaves a run incomparable. A result.json without its diff.patch is a
        // truncated record, and a request requests.json doesn't have is a round the specs don't cover: either way the
        // run's verdicts go unchecked, which the check has to stop for rather than report as a run it skipped
        if (request === undefined) {
            throw new Error(`run ${ run.id }, in ${ round }: requests.json has no ${ run.request }, so its verdicts were never compared`);
        }
        if (diff === undefined) {
            throw new Error(`run ${ run.id }, in ${ round }: it has a result.json, but no diff.patch, so its verdicts were never compared`);
        }
        return RunReplay.of({ round, run, ...this.compareVerdicts(round, run, request, commit, diff, record.checks), ...skillReads });
    }

    /** The specs' pattern rules' verdicts, and conventions.ts's, on the run's working copy, rebuilt */
    private compareVerdicts(round: string, run: PlannedRun, request: Request, commit: string, diff: string, recorded: readonly Check[]): { rules?: number, differences?: VerdictDifference[], earlier?: EarlierDifference[], incomparable?: string } {
        const { specs, workingCopy, conventions, work, filesystem } = this.dependencies;
        const directory = join(work, 'replay', 'runs', round, run.id);
        let rebuilt: WorkingCopyRebuild;
        try {
            rebuilt = workingCopy(directory, { commit, fixture: request.fixture }, diff);
        }
        catch (error) {
            // anything but a diff that doesn't apply stops the check: a run it can't rebuild is a run it hasn't compared
            filesystem.remove(directory);
            throw new Error(`run ${ run.id }, in ${ round }: its working copy couldn't be built: ${ (error as Error).message }`);
        }
        if (rebuilt.diffDidNotApply !== undefined) {
            filesystem.remove(directory);
            return { incomparable: rebuilt.diffDidNotApply };
        }
        const copy = rebuilt.copy;
        try {
            const today = conventions(copy.files, copy.project);
            const change = Change.of(copy.files, copy.project.before);
            const verdictOf = (checks: readonly Check[], rule: string) => checks.find(check => check.item === rule);
            const rules = [ ...specs.rules.values() ].filter(rule => rule.patterns);
            const differences = rules.flatMap((rule): VerdictDifference[] => {
                const theirs = rule.patterns!.verdictOn(change);
                const ours = verdictOf(today, rule.name);
                const conventionsVerdict = ours?.verdict ?? 'n/a';
                return conventionsVerdict === theirs.verdict.name ? [] : [ {
                    rule: rule.name,
                    conventions: conventionsVerdict,
                    specs: theirs.verdict.name,
                    evidence: { conventions: ours?.evidence ?? [], specs: theirs.evidence },
                } ];
            });
            const earlier = rules.flatMap((rule): EarlierDifference[] => {
                const then = verdictOf(recorded, rule.name)?.verdict ?? 'n/a';
                const now = verdictOf(today, rule.name)?.verdict ?? 'n/a';
                return then === now ? [] : [ { rule: rule.name, recorded: then, today: now } ];
            });
            return { rules: rules.length, differences, earlier };
        }
        finally {
            filesystem.remove(directory);
        }
    }
}

/** Where the migration check writes its report: `<out>/replay/replay.md` and `replay.json`. */
export class ReplayFiles {

    readonly markdown: string;
    readonly json: string;
    private readonly filesystem: Pick<Filesystem, 'writeFile'>;

    constructor(out: string, filesystem: Pick<Filesystem, 'writeFile'>) {
        this.markdown = join(out, 'replay', 'replay.md');
        this.json = join(out, 'replay', 'replay.json');
        this.filesystem = filesystem;
    }

    save(report: ReplayReport): void {
        this.filesystem.writeFile(this.json, `${ JSON.stringify(report, null, 2) }\n`);
        this.filesystem.writeFile(this.markdown, report.toMarkdown());
    }
}

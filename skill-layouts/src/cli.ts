// pnpm run eval:skill-layouts -- --check-references --specs <dir> --serenity-js <clone> --out <dir> [--template <dir>] [--work <dir>] [--unsandboxed]
// pnpm run eval:skill-layouts -- --calibrate [--dry-run] --rounds <dir>,<dir> [--specs <dir>] [--rules <rule>,<rule>] --template <dir> --out <dir> [--work <dir>]
// pnpm run eval:skill-layouts -- --validate --specs <dir>
//
// Checks a specs directory, and the references of its cases, and calibrates the judge on the rounds the reviewer
// scored. The layouts evaluation that ran the agents is gone; see the README next to this directory's src/.
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { adapterOf, agentHomesIn, prepareAgentHomes, versionOf } from './agents/index.ts';
import { ensurePortFree, withApiServer } from './api-server.ts';
import { CaseProjects, type CaseReferenceCheck, CaseReferenceChecks } from './case-references.ts';
import { run, runBuffer, spawnWithTimeout } from './child-processes.ts';
import { hashOf } from './conditions.ts';
import { CHECKLIST, type ChecklistItem, exercises } from './conventions.ts';
import { harnessBlinding, harnessSkillDirectories } from './harness-skills.ts';
import { Calibration, CalibrationFiles, type CalibrationSpecs } from './judging/calibration.ts';
import { ExampleProjects } from './judging/examples.ts';
import { type Filesystem, nodeFilesystem } from './judging/filesystem.ts';
import { Judge, JudgePrompt, type Spawn } from './judging/judge.ts';
import { CalibrationProtocol } from './judging/protocol.ts';
import { RecordedRounds } from './judging/recorded-round.ts';
import { ReviewGuide } from './judging/review-guide.ts';
import { JudgeIdentity } from './judging/session-store.ts';
import { FixtureHistory, ProjectBuilder } from './judging/starting-project.ts';
import { JudgeWorkspace } from './judging/workspace.ts';
import { evalRoot } from './layouts.ts';
import { checkTemplateCommit, packPackages, prepareProject, withoutSkills } from './project.ts';
import { referenceFilesOf, withoutMarkers } from './references.ts';
import { loadRequests } from './requests.ts';
import { Results } from './results.ts';
import { REVIEW_GUIDE } from './review.ts';
import { filesIn, gitDirectoryDiff } from './rules.ts';
import { type CheckOptions, type Config, loadConfig, resultOf } from './runs.ts';
import { checksSandbox } from './sandbox.ts';
import { Specs } from './specs.ts';
import { Work } from './work.ts';
import { WorkingCopyPaths } from './working-copy-paths.ts';

export interface Arguments {
    serenityJs: string;
    template: string;
    /** Where the results go, such as `<out>/check-references` or `<out>/calibration` */
    out: string;
    /** Where the projects and the working copies go, outside any repository */
    work: string;
    /** Only check that every case's reference solution, of the specs directory, passes, and fails with its expected value made wrong */
    checkReferencesOnly: boolean;
    /** Run tsc and npm test without a sandbox where sandbox-exec isn't available, rather than refuse to */
    unsandboxed: boolean;
    /** Only judge the runs the reviewer scored in the rounds, and compare the judge's verdicts with theirs */
    calibrateOnly: boolean;
    /** The recorded rounds' results that --calibrate reads, each a mode's directory, such as `<round>/pilot` */
    rounds: string[];
    /** Only write what --calibrate's judge would be given, in <out>/calibration/inputs.json, without starting it */
    dryRun: boolean;
    /** The checklist's items, or the specs' rules, --calibrate judges and reports; every one without --rules */
    rules: string[] | undefined;
    /** Only check the specs directory, and list everything that's wrong with it */
    validateOnly: boolean;
    /**
     * The specs directory --validate checks, whose cases' references --check-references checks, or whose rules
     * --calibrate judges, with their examples
     */
    specs: string | undefined;
}

const USAGE = 'usage: eval:skill-layouts --check-references --specs <dir> --serenity-js <clone> --out <dir> [--template <dir>] [--work <dir>] [--unsandboxed]\n'
    + '       eval:skill-layouts --calibrate [--dry-run] --rounds <dir>,<dir> [--specs <dir>] [--rules <rule>,<rule>] --template <dir> --out <dir> [--work <dir>]\n'
    + '       eval:skill-layouts --validate --specs <dir>';

export function parseArguments(argv: string[], cwd: string): Arguments {
    const options = new Map<string, string>();
    const flags = new Set<string>();
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        if ([ '--check-references', '--unsandboxed', '--calibrate', '--validate', '--dry-run' ].includes(argument)) {
            flags.add(argument);
        }
        else if ([ '--serenity-js', '--template', '--out', '--work', '--rounds', '--rules', '--specs' ].includes(argument) && argv[index + 1] && ! argv[index + 1].startsWith('--')) {
            options.set(argument, argv[++index]);
        }
        else if (argument !== '--') {
            throw new Error(USAGE);
        }
    }

    // a list names something at least once, and nothing twice
    const listOf = (option: string, what: string) => {
        const list = options.get(option)?.split(',').map(item => item.trim()).filter(Boolean);
        if (list?.length === 0) {
            throw new Error(`${ option } takes at least one ${ what }`);
        }
        const repeated = list?.find((item, index) => list.indexOf(item) !== index);
        if (repeated !== undefined) {
            throw new Error(`${ option } names ${ repeated } more than once`);
        }
        return list;
    };

    const checkReferencesOnly = flags.has('--check-references');
    const calibrateOnly = flags.has('--calibrate');
    const validateOnly = flags.has('--validate');
    // what an option goes with, when it's given without it
    const dryRun = flags.has('--dry-run');
    if (dryRun && ! calibrateOnly) {
        throw new Error(`--dry-run goes with --calibrate: it writes what the judge would be given, in <out>/calibration/inputs.json, and starts no judge\n${ USAGE }`);
    }
    const rules = listOf('--rules', 'rule');
    if (rules && ! calibrateOnly) {
        throw new Error(`--rules goes with --calibrate: the rules to judge and report, of the checklist's items, or of the specs directory's rules with --specs\n${ USAGE }`);
    }
    const specs = options.get('--specs');
    if (specs !== undefined && ! validateOnly && ! checkReferencesOnly && ! calibrateOnly) {
        throw new Error(`--specs <dir> goes with --validate, --check-references or --calibrate: the specs directory to check, whose cases' references to check, or whose rules to calibrate the judge on\n${ USAGE }`);
    }
    // there's one command to give
    const commands = [ checkReferencesOnly, calibrateOnly, validateOnly ].filter(Boolean).length;
    if (commands > 1) {
        throw new Error(USAGE);
    }
    const rounds = listOf('--rounds', 'round');
    if (calibrateOnly !== (rounds !== undefined)) {
        throw new Error(`--calibrate and --rounds <dir>,<dir> go together: the recorded rounds' results, each a mode's directory, such as <round>/pilot\n${ USAGE }`);
    }
    // and nothing to do without one
    if (commands === 0) {
        throw new Error(USAGE);
    }
    // it runs the judge only, on the rounds' recorded runs, so it runs no checks
    if (calibrateOnly && [ ...flags ].filter(flag => flag !== '--dry-run').length > 1) {
        throw new Error(USAGE);
    }
    // with --specs, --rules names the specs' rules, which calibrationOf checks once it has read them
    const unknownRule = specs === undefined ? rules?.find(rule => ! CHECKLIST.some(item => item.id === rule)) : undefined;
    if (unknownRule !== undefined) {
        throw new Error(`--rules names ${ unknownRule }, which isn't an item of the checklist: ${ CHECKLIST.map(item => item.id).join(', ') }`);
    }
    // it reads the specs directory only, so it takes nothing else
    if (validateOnly && specs === undefined) {
        throw new Error(`--validate and --specs <dir> go together: the specs directory to check, with its cases/, rules/ and projects/\n${ USAGE }`);
    }
    if (checkReferencesOnly && specs === undefined) {
        throw new Error(`--check-references and --specs <dir> go together: the specs directory whose cases' references to check\n${ USAGE }`);
    }
    if (validateOnly && (flags.size > 1 || options.size > 1)) {
        throw new Error(USAGE);
    }
    const serenityJs = options.get('--serenity-js');
    if (! serenityJs && checkReferencesOnly) {
        throw new Error(`--serenity-js <clone> is required: a compiled clone of serenity-js/serenity-js, whose packages the references are checked with\n${ USAGE }`);
    }
    const out = options.get('--out');
    if (! out && ! validateOnly) {
        throw new Error(`--out <dir> is required: where the results go, e.g. --out ~/skill-layouts-results\n${ USAGE }`);
    }
    const clone = resolve(cwd, serenityJs ?? '.');

    return {
        serenityJs: clone,
        template: resolve(cwd, options.get('--template') ?? join(dirname(clone), 'serenity-js-mocha-template')),
        // --validate writes nothing
        out: out ? resolve(cwd, out) : '',
        work: resolve(cwd, options.get('--work') ?? join(tmpdir(), 'skill-layouts')),
        checkReferencesOnly,
        unsandboxed: flags.has('--unsandboxed'),
        calibrateOnly,
        dryRun,
        rounds: (rounds ?? []).map(round => resolve(cwd, round)),
        rules,
        validateOnly,
        specs: specs === undefined ? undefined : resolve(cwd, specs),
    };
}

const log = (message: string) => console.log(`eval:skill-layouts: ${ message }`);

/**
 * Checks the references of every case of the specs directory, as checkCaseReferences does. It runs tsc and npm test as
 * the evaluation's checks run, under sandbox-exec, so it refuses to check anything where sandbox-exec can't start,
 * unless it's given --unsandboxed.
 */
export async function checkReferences(
    args: Arguments,
    { sandboxProblems: problems, config = loadConfig() }: { sandboxProblems?: () => string[], config?: Config } = {},
): Promise<void> {
    const sandbox = checksSandbox(process.platform, { unsandboxed: args.unsandboxed });
    const refusals = problems ? problems() : sandbox.problems;
    if (refusals.length > 0) {
        throw new Error(`nothing checked: ${ refusals.join('; ') }`);
    }
    if (args.specs === undefined) {
        throw new Error(`--check-references and --specs <dir> go together: the specs directory whose cases' references to check\n${ USAGE }`);
    }
    await checkCaseReferences(args, args.specs, { checks: sandbox.checks, config });
}

/**
 * Checks the references of every case of a specs directory: each in its
 * project, the template at the projects' commit with layout None's packages installed, the project's fixture and its
 * replacements, with a local API server of its own. It refuses specs that aren't valid, and specs whose projects start
 * from more than one template, since --template is a clone of one, before it packs or prepares anything.
 */
async function checkCaseReferences(args: Arguments, directory: string, { checks: options, config }: { checks: CheckOptions, config: Config }): Promise<void> {
    const specs = validSpecs(directory);
    const templates = new Map<string, string[]>();
    for (const project of specs.projects.values()) {
        const { repository, commit } = project.definition.template;
        templates.set(`${ repository } at ${ commit }`, [ ...templates.get(`${ repository } at ${ commit }`) ?? [], project.name ]);
    }
    if (templates.size !== 1) {
        throw new Error(`the projects start from ${ templates.size } templates, and --check-references --specs checks the references in one: ${ [ ...templates ].map(([ template, projects ]) => `${ template } (${ projects.join(', ') })`).join(', ') }`);
    }
    const { commit } = [ ...specs.projects.values() ][0].definition.template;
    await ensurePortFree(config.apiServer.port);
    checkTemplateCommit(args.template, commit);
    const store = Results.ofReferences(args.out);
    mkdirSync(store.directory, { recursive: true });

    log(`packing the packages in ${ args.serenityJs }`);
    const packed = packPackages(args.serenityJs, args.work);
    log(`installing the packages, without their skills, into a copy of ${ args.template }, at ${ commit }`);
    const project = prepareProject({ directory: args.template, commit }, withoutSkills(packed, args.work), args.work, store.savedLockfile('none'));

    const filesystem = nodeFilesystem();
    const references = new CaseReferenceChecks({
        projects: new CaseProjects({ filesystem, paths: new WorkingCopyPaths(filesystem) }),
        filesystem,
        copyProject: (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true }),
        filesIn,
        command: (command, commandArgs, { cwd, logFile, timeoutMinutes, directories }) => resultOf(command, commandArgs, cwd, logFile, timeoutMinutes, { ...options, directories }),
        work: new Work(args.work),
        results: store,
        testTimeoutMinutes: config.testTimeoutMinutes,
    });
    const checks: CaseReferenceCheck[] = [];
    for (const found of specs.cases.values()) {
        const check = await withApiServer(store.referenceServerLog(found.name), config.apiServer.port, server =>
            references.check(found, specs.projects.get(found.definition.project)!, project, server.urls));
        console.log(String(check));
        checks.push(check);
    }
    const failed = checks.filter(check => ! check.ok).map(check => check.name);
    if (failed.length > 0) {
        throw new Error(`${ failed.length } of ${ counted(checks.length, 'case') }' references failed their check: ${ failed.join(', ') }`);
    }
    log(`the references of all ${ counted(checks.length, 'case') } pass, and ${ checks.filter(check => check.madeWrong).length } of them fail with their expected values made wrong`);
}

/** What a calibration is composed of, besides the arguments: its configuration, and the dependencies it runs with. */
export interface CalibrationSetup {
    config: Pick<Config, 'judge' | 'runTimeoutMinutes' | 'apiServer'>;
    env: NodeJS.ProcessEnv;
    spawn: Spawn;
    /** The judge's agent's version, which is part of the identity its sessions are reused by */
    version: string;
    protocol: CalibrationProtocol;
    /** What every part of the calibration reads and writes files with */
    filesystem: Filesystem;
    log: (message: string) => void;
}

/**
 * The specs directory's rules, as the calibration judges them: checked first, refused, with every problem, when there's
 * any, and in the checklist's order where they're in it, then in the specs' order. --rules may only name them.
 */
function calibrationSpecsOf(directory: string, rules: readonly string[] | undefined, filesystem: Filesystem): CalibrationSpecs {
    const specs = Specs.read(directory, gitDirectoryDiff(run));
    const problems = specs.validate();
    if (problems.length > 0) {
        throw new Error(specsProblems(directory, problems));
    }
    const names = [ ...specs.rules.keys() ];
    const ordered = [ ...CHECKLIST.map(item => item.id).filter(id => names.includes(id)), ...names.filter(name => ! CHECKLIST.some(item => item.id === name)) ];
    const unknown = rules?.find(rule => ! names.includes(rule));
    if (unknown !== undefined) {
        throw new Error(`--rules names ${ unknown }, which isn't a rule of the specs directory: ${ ordered.join(', ') }`);
    }
    const inOrder = ordered.map(name => specs.rules.get(name)!);
    return {
        rules: inOrder.map(rule => rule.judgeRule()),
        examples: inOrder.filter(rule => rule.isJudged()).flatMap(rule => rule.examples.map(example => ({ rule: rule.name, example }))),
        projects: new ExampleProjects({ run }, hashOf, filesystem),
    };
}

/**
 * The calibration of the judge `setup` configures, over the checklist, the review guide and the requests as they are;
 * with `args.specs`, over that specs directory's rules, and their examples, instead of the checklist's.
 */
export function calibrationOf(args: Pick<Arguments, 'template' | 'out' | 'work' | 'rules'> & Partial<Pick<Arguments, 'specs' | 'dryRun'>>, { config, env, spawn, version, protocol, filesystem, log: logged }: CalibrationSetup): Calibration {
    const commands = { run, runBuffer };
    const { requests, heldBack } = loadRequests();
    const adapter = adapterOf(config.judge.agent);
    const specs = args.specs === undefined ? undefined : calibrationSpecsOf(args.specs, args.rules, filesystem);
    const items = specs ? specs.rules.map(rule => rule.id) : CHECKLIST.map(item => item.id);
    return new Calibration({
        judge: new Judge({
            adapter,
            model: config.judge.model,
            // a dry run starts no judge, so it leaves the homes of a calibration that may be running as they are
            homes: (args.dryRun ? agentHomesIn : prepareAgentHomes)(join(args.work, 'homes', 'judge'), new Work(args.work).npmCache),
            spawn,
            env,
            timeoutMs: config.runTimeoutMinutes * 60_000,
            prompt: JudgePrompt.forProject(),
            skills: harnessSkillDirectories(),
            filesystem,
        }),
        blinding: harnessBlinding(),
        identity: JudgeIdentity.of(config.judge.agent, config.judge.model, version),
        files: new CalibrationFiles(args.out, filesystem),
        guide: ReviewGuide.parse(readFileSync(REVIEW_GUIDE, 'utf8'), CHECKLIST),
        protocol,
        checklist: { items: CHECKLIST.map(item => item.id), exercises: (request, item) => exercises(request, item as ChecklistItem) },
        ...(args.rules ? { rules: args.rules } : {}),
        ...(specs ? { specs } : {}),
        requests: new Map([ ...requests, ...heldBack ].map(request => [ request.id, request ])),
        rounds: new RecordedRounds({ items }),
        references: { filesOf: request => withoutMarkers(referenceFilesOf(request)) },
        projects: new ProjectBuilder(commands, hashOf, filesystem),
        fixtures: new FixtureHistory(evalRoot, commands, filesystem),
        template: args.template,
        // a dry run rebuilds the projects where a calibration that may be running doesn't, since it removes them again
        work: args.dryRun ? join(args.work, 'dry-run') : args.work,
        filesystem,
        workspace: new JudgeWorkspace({ root: join(args.work, 'judge'), filesystem, randomName: () => randomBytes(4).toString('hex') }),
        log: logged,
    });
}

/**
 * Judges every run the reviewer scored in the recorded rounds, three times, and compares the judge's verdicts with
 * theirs, item by item, in <out>/calibration/calibration.md; with --specs, on the specs directory's rules, and their
 * examples too. It runs the judge's agent, so it needs its credential. With --dry-run, it only writes what the judge
 * would be given, in <out>/calibration/inputs.json, and starts no judge, so it needs none.
 */
export async function calibrateJudge(args: Arguments, { config = loadConfig(), env = process.env }: { config?: Config, env?: NodeJS.ProcessEnv } = {}): Promise<void> {
    const adapter = adapterOf(config.judge.agent);
    const problem = adapter.credentialProblem(env);
    // a dry run starts no judge, so it needs no credential
    if (problem && ! args.dryRun) {
        throw new Error(`nothing judged: ${ problem }`);
    }
    for (const round of args.rounds) {
        if (! existsSync(join(round, 'mapping.json'))) {
            throw new Error(`${ round } isn't a round's results: it has no mapping.json`);
        }
    }
    const filesystem = nodeFilesystem();
    const calibration = calibrationOf(args, { config, env, spawn: spawnWithTimeout, version: versionOf(adapter), protocol: new CalibrationProtocol(), filesystem, log });
    if (args.dryRun) {
        const inputs = await calibration.inputs(args.rounds);
        log(`what the judge would be given, in ${ inputs.sessions.length } sessions, without judging: ${ new CalibrationFiles(args.out, filesystem).inputs }`);
        return;
    }
    await calibration.run(args.rounds);
    log(`the judge's verdicts compared with the reviewer's: ${ new CalibrationFiles(args.out, filesystem).markdown }`);
}

/**
 * Checks a specs directory: its layout, its files' fields, what its cases name, its reference solutions' markers, and
 * every pattern rule against its examples. Throws with every problem, each with its file, when there's any.
 */
export function validateSpecs(directory: string, logged: (message: string) => void = log): void {
    const specs = validSpecs(directory);
    const examples = [ ...specs.rules.values() ].filter(rule => rule.patterns).reduce((sum, rule) => sum + rule.examples.length, 0);
    logged(`${ directory } is valid: ${ counted(specs.cases.size, 'case') }, ${ counted(specs.projects.size, 'project') } and ${ counted(specs.rules.size, 'rule') }, with the patterns' ${ counted(examples, 'example') } checked`);
}

/** The specs directory, read; it throws with every problem, each with its file, when there's any. */
function validSpecs(directory: string): Specs {
    const specs = Specs.read(directory, gitDirectoryDiff(run));
    const problems = specs.validate();
    if (problems.length > 0) {
        throw new Error(specsProblems(directory, problems));
    }
    return specs;
}

const counted = (count: number, thing: string) => `${ count } ${ thing }${ count === 1 ? '' : 's' }`;

/** Every problem of a specs directory, each with its file, as --validate lists them */
function specsProblems(directory: string, problems: readonly string[]): string {
    return [ `${ directory } has ${ counted(problems.length, 'problem') }:`, ...problems.map(problem => `  ${ problem }`) ].join('\n');
}

if (import.meta.main) {
    try {
        const args = parseArguments(process.argv.slice(2), process.cwd());
        if (args.validateOnly) {
            validateSpecs(args.specs!);
        }
        else if (args.calibrateOnly) {
            await calibrateJudge(args);
        }
        else {
            await checkReferences(args);
        }
    }
    catch (error) {
        console.error(`eval:skill-layouts: ${ (error as Error).message }`);
        process.exitCode = 1;
    }
}

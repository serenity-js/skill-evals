// run <specs>: runs the agents on the cases of a specs directory, each case by each agent, as many times as it's
// repeated, in a random order, each in a working copy of its own, and saves what each run left: the agent's stream and
// log, and the diff of what it changed. Then it scores each run, as run-scoring.ts does, and saves its result. The
// project the runs start from has the skills the packages ship.
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import type { CommandModule } from 'yargs';

import { AgentRuns, type PerformedRun, type StartAgent } from '../agent-runs.ts';
import type { ToolDirectories } from '../agent-tools.ts';
import { adapterOf, type Agent, AGENTS, NOT_INSTALLED, prepareAgentHomes } from '../agents/index.ts';
import type { ApiServerUrls, ServerRequest } from '../api-server.ts';
import { CaseProjects, type CheckCommand } from '../case-references.ts';
import { run } from '../child-processes.ts';
import { type Config, evalRoot } from '../config.ts';
import type { Filesystem } from '../filesystem.ts';
import { harnessSkillDirectories } from '../harness-skills.ts';
import { InstalledSkills } from '../installed-skills.ts';
import { Planner, type Randomness } from '../plan.ts';
import { checkTemplateCommit, packPackages, prepareProject, shippedSkillDirectories } from '../project.ts';
import { ResultsDirectory } from '../results/results-directory.ts';
import { Summary } from '../results/summary.ts';
import { RunConditions } from '../run-conditions.ts';
import { RunRepository } from '../run-repository.ts';
import { RunScoring, StopsTheEvaluation } from '../run-scoring.ts';
import { preflightProblems } from '../runs.ts';
import type { SandboxDenial } from '../sandbox-denials.ts';
import { copyTree, fingerprintOf } from '../tree.ts';
import { Work } from '../work.ts';
import { WorkingCopyPaths } from '../working-copy-paths.ts';
import { counted, templateOf, validSpecs } from './specs-directory.ts';
import { notEmpty } from './usage.ts';

export interface RunArguments {
    /** The specs directory whose cases the agents run */
    specs: string;
    /** A compiled clone of serenity-js/serenity-js, whose packages the runs install */
    serenityJs: string;
    /** Where the results go */
    out: string;
    /** A clone of the template the specs' projects start from */
    template: string;
    /** Where the project and the runs' working copies and homes go, outside any repository */
    work: string;
    agents: Agent[];
    /** How many times each agent runs each case */
    repeats: number;
    /** The cases to run, by name; every case of the specs directory when undefined */
    cases: string[] | undefined;
}

/** What runCases is given: the configuration, the host it runs on, and what it runs and writes with */
export interface RunCasesDependencies {
    config: Config;
    host: NodeJS.ProcessEnv;
    /** The user's home directory, whose personal skills would reach Copilot's runs */
    userHome: string;
    /** The project the runs start from: the template at `template.commit`, with the packages and their skills installed */
    prepare: (template: { directory: string, commit: string }, savedLockfile: string) => string;
    /** Starts the local API server, logging to `log`, for as long as `use` takes, which can read the requests it logged */
    withServer: <T>(log: string, use: (server: { urls: ApiServerUrls, requests(): ServerRequest[] }) => Promise<T>) => Promise<T>;
    /** The tools the agents' shell commands run, as the host's PATH has them, such as node */
    tools: ToolDirectories;
    /** The TMPDIR of the run with ID `id`, its own, as runTemporaryDirectory has it */
    temporaryDirectory: (id: string) => string;
    /** Where the host's PATH has a command, such as an agent's CLI, or `undefined` */
    locate: (command: string) => string | undefined;
    startAgent: StartAgent;
    /** What an agent's CLI says its version is, or `not installed` when it can't start, as versionOf in agents/ says */
    versionOf: (agent: Agent) => string;
    /** Refuses a port of the local API server that something else listens on */
    checkPort: () => Promise<void>;
    /** Runs one of the harness's checks, tsc or npm test, sandboxed, without credentials, as resultOf in runs.ts does */
    checks: CheckCommand;
    /** What keeps the harness from sandboxing its checks here, such as a system without sandbox-exec */
    checksSandboxProblems: () => string[];
    /** The URLs, of the harness's probes of the local API server, that get no answer */
    probe: (urls: string[]) => Promise<string[]>;
    /** The commit a revision of a directory's repository stands for, HEAD by default, as git.ts' commitOf has it */
    commitOf: (directory: string, revision?: string) => string | undefined;
    /** A SHA-256 of a file, or of a directory's files, as tree.ts' hashOf has it, for conditions.json */
    hashOf: (path: string) => string;
    randomness: Randomness;
    filesystem: Filesystem;
    log: (message: string) => void;
}

/** Why a run couldn't be run, in a line: what a command it ran said went wrong, such as git's fatal error, or else the error's own first line */
function whyOf(error: Error & { stderr?: unknown }): string {
    const said = String(error.stderr ?? '').split('\n').find(line => /^(fatal|error):/.test(line));
    return said ?? error.message.split('\n')[0];
}

/** The name the template's repository has, such as serenity-js-mocha-template, which its saved lockfile is kept under */
const templateNameOf = (repository: string) => basename(repository.replace(/\/+$/, '')).replace(/\.git$/, '');

/**
 * Runs the agents on the cases of the specs directory, and saves each run's stream, log, diff and result in `args.out`.
 * It stops at a run whose agent answered with another model than the pinned one, or whose checks the local API server
 * didn't answer. Before it prepares anything, it refuses specs that aren't valid, a case they don't have, an agent
 * without its pinned model or its credential, or whose CLI isn't installed, Copilot while it would read the user's
 * personal skills, a system where the harness can't sandbox its checks, results that already have runs, specs whose
 * projects don't start from one template, and a port of the local API server that's in use.
 */
export async function runCases(args: RunArguments, dependencies: RunCasesDependencies): Promise<void> {
    const { config, host, userHome, prepare, withServer, tools, temporaryDirectory, locate, startAgent, versionOf, checkPort, checks, checksSandboxProblems, probe, commitOf, hashOf, randomness, filesystem, log } = dependencies;

    const specs = validSpecs(args.specs);
    const names = [ ...specs.cases.keys() ];
    const unknown = (args.cases ?? []).filter(name => ! specs.cases.has(name));
    if (unknown.length > 0) {
        throw new Error(`the specs directory has no case ${ unknown.join(', ') }: it has ${ names.join(', ') }`);
    }
    const conditions = new RunConditions({ home: userHome, commitOf, hashOf, filesystem });
    const problems = [
        ...conditions.checkoutProblems(args.serenityJs),
        ...preflightProblems(args.agents, config, host, { home: userHome, sandboxProblems: checksSandboxProblems }),
        ...args.agents.filter(agent => versionOf(agent) === NOT_INSTALLED).map(agent => `${ adapterOf(agent).executable }, the CLI of ${ agent }, isn't installed, or doesn't start`),
    ];
    if (problems.length > 0) {
        throw new Error(`nothing run: ${ problems.join('; ') }`);
    }
    const results = new ResultsDirectory(args.out, filesystem);
    if (filesystem.exists(join(args.out, ResultsDirectory.planFile))) {
        throw new Error(`${ args.out } has runs already: give another --out, or none, for a new one in target/`);
    }

    const { repository, commit } = templateOf(specs, 'run runs the cases in one');
    await checkPort();
    const lockfile = { template: templateNameOf(repository), path: results.lockfile(templateNameOf(repository)) };
    // the commit the packages are packed from, as they're packed
    const cloneCommit = commitOf(args.serenityJs);
    if (cloneCommit === undefined) {
        throw new Error(`${ args.serenityJs } is no longer at a commit`);
    }
    const prepared = prepare({ directory: args.template, commit }, lockfile.path);
    const templateCommit = commitOf(args.template, commit);
    if (templateCommit === undefined) {
        throw new Error(`${ args.template } doesn't have commit ${ commit }, which the projects start from`);
    }
    // what the runs evaluate, saved with the plan, before any run starts, so the results of one that stops say it too
    const evaluated = conditions.of({
        clone: args.serenityJs, cloneCommit, specs, cases: args.cases ?? names, template: { repository, commit: templateCommit }, lockfile,
        skillDirectories: shippedSkillDirectories(args.serenityJs), port: config.apiServer.port,
        agents: Object.fromEntries(args.agents.map(agent => [ agent, { model: config.models[agent], version: versionOf(agent) } ])),
    });
    const plan = new Planner(randomness).plan({ cases: args.cases ?? names, agents: args.agents, repeats: args.repeats });
    results.savePlan(plan);
    results.saveConditions(evaluated);
    log(`${ counted(plan.length, 'run') } planned, in ${ args.out }`);

    const projects = new CaseProjects({ filesystem, paths: new WorkingCopyPaths(filesystem) });
    const runRepository = new RunRepository({ run, filesystem, host, repositories: new Work(args.work).repositories });
    const runs = new AgentRuns({
        projects,
        filesystem,
        copyProject: copyTree,
        repository: runRepository,
        prepareHomes: prepareAgentHomes,
        temporaryDirectory,
        tools,
        locate,
        startAgent,
        work: new Work(args.work),
        results,
        models: config.models,
        runTimeoutMinutes: config.runTimeoutMinutes,
        host,
        fingerprint: fingerprintOf,
    });
    // a case can only be scored on reading the skill files the packages ship, which the project has, as it's prepared
    const installed = new InstalledSkills(prepared, filesystem);
    const skillFiles = new Map([ ...new Set(plan.map(({ case: name }) => name)) ].map(name => {
        const needed = specs.cases.get(name)!.definition.skills;
        return [ name, { needed, unshipped: installed.missingOf(needed) } ];
    }));
    for (const [ name, { needed, unshipped } ] of skillFiles) {
        if (needed.length > 0 && unshipped.length === needed.length) {
            log(`the packages ship none of the skill files ${ name } needs, ${ needed.join(', ') }, so its runs' loading is n/a`);
        }
    }
    const scoring = new RunScoring({
        projects,
        filesystem,
        checks,
        probe,
        results,
        models: config.models,
        skills: harnessSkillDirectories(),
        rules: [ ...specs.rules.values() ],
        testTimeoutMinutes: config.testTimeoutMinutes,
        versionOf,
        unshippedOf: found => {
            const files = skillFiles.get(found.name);
            if (files === undefined) {
                throw new Error(`${ found.name } isn't a case the plan runs, whose skill files were checked when the project was prepared`);
            }
            return files.unshipped;
        },
    });
    // as the project is now, before any run, so a run whose copy of it isn't can be refused
    const project = runs.prepared(prepared);
    // a run that can't be run, such as an agent that won't start, or a working copy its agent left without a diff,
    // stops only itself: the others are still run, and the runs that couldn't be are named once they've all been tried
    const failed: Array<{ id: string, why: string }> = [];
    // a run whose loading leaves out skill files its case needs that the packages don't ship, by the files
    const unshipped: Array<{ id: string, case: string, files: readonly string[] }> = [];
    // a run whose agent finished, but whose stream its adapter can't read, so there's nothing to score it by
    const unscored: Array<{ id: string, why: string }> = [];
    // a run that couldn't run the project's tests is still saved, but named, and run fails, once they've all been tried,
    // so that its results don't pass for what the agent can do; a run whose sandbox refused only other commands is
    // named, as its results save them, for its scoring
    const untested: Array<{ id: string, what: string, problems: string[] }> = [];
    const refused: Array<{ id: string, what: string, denials: readonly SandboxDenial[] }> = [];
    // a run whose agent chose not to run the project's tests, which isn't its environment's doing, as its results say
    const notTested: Array<{ id: string, what: string }> = [];
    // a run whose agent sent its tests to another host than the local API server, which its sandbox blocked, as it should
    const sentElsewhere: Array<{ id: string, what: string, hosts: readonly string[] }> = [];
    const agentRequests = (server: { requests(): ServerRequest[] }) => server.requests().filter(request => ! request.probe).length;
    // what to say of the runs that were tried, once they all have been, or the evaluation stopped: it logs those it
    // names, and returns what it fails for
    const concluded = (): string[] => {
        if (unshipped.length > 0) {
            const byCase = Map.groupBy(unshipped, ({ case: name, files }) => `${ name } (${ files.join(', ') })`);
            const one = unshipped.length === 1;
            log(`${ unshipped.length } of ${ counted(plan.length, 'run') } ${ one ? 'was' : 'were' } scored without skill files ${ one ? 'its case needs' : 'their cases need' }, which the packages don't ship: ${
                [ ...byCase ].map(([ files, runs ]) => `${ files }: ${ runs.map(({ id }) => id).join(', ') }`).join('; ') }`);
        }
        if (notTested.length > 0) {
            const one = notTested.length === 1;
            log(`${ notTested.length } of ${ counted(plan.length, 'run') } didn't run the project's tests, as ${ one ? 'its' : 'their' } results say: ${
                notTested.map(({ id, what }) => `${ id } (${ what })`).join(', ') }`);
        }
        if (sentElsewhere.length > 0) {
            const one = sentElsewhere.length === 1;
            log(`${ sentElsewhere.length } of ${ counted(plan.length, 'run') } sent ${ one ? 'its' : 'their' } tests to another host than the local API server, which the sandbox blocked, as ${ one ? 'its' : 'their' } results say: ${
                sentElsewhere.map(({ id, what, hosts }) => `${ id } (${ what }: ${ hosts.join(', ') })`).join(', ') }`);
        }
        if (refused.length > 0) {
            const one = refused.length === 1;
            log(`${ refused.length } of ${ counted(plan.length, 'run') } ${ one ? 'was' : 'were' } refused commands other than the project's tests and type check, as ${ one ? 'its' : 'their' } results say: ${
                refused.map(({ id, what, denials }) => `${ id } (${ what }: ${ said(denials) })`).join(', ') }`);
        }
        return [
            ...failed.length === 0 ? [] : [ `${ failed.length } of ${ counted(plan.length, 'run') } couldn't be run: ${ failed.map(({ id, why }) => `${ id } (${ why })`).join(', ') }` ],
            ...unscored.length === 0 ? [] : [ `${ unscored.length } of ${ counted(plan.length, 'run') } couldn't be scored: ${ unscored.map(({ id, why }) => `${ id } (${ why })`).join(', ') }` ],
            ...untested.length === 0 ? [] : [ `${ untested.length } of ${ counted(plan.length, 'run') } couldn't run the project's tests, so their results don't show what the agents can do: ${
                untested.map(({ id, what, problems }) => `${ id } (${ what }: ${ problems.join('; ') })`).join(', ') }` ],
        ];
    };
    // the statistics of the runs that were scored, once they've all been tried, or the evaluation stopped, or failed;
    // one that can't be saved, such as for a result.json that doesn't read, is said, rather than hide why runs failed
    const summarised = (): string | undefined => {
        try {
            results.saveSummary(Summary.of(plan.filter(({ id }) => results.hasResult(id)).map(({ id }) => results.result(id))));
            return undefined;
        }
        catch (error) {
            const why = `couldn't save the summary: ${ error instanceof Error ? error.message.split('\n')[0] : String(error) }`;
            log(why);
            return why;
        }
    };
    try {
        await withServer(results.serverLog, async server => {
            for (const planned of plan) {
                const found = specs.cases.get(planned.case)!;
                const what = `${ planned.agent } on ${ planned.case }`;
                const ran = `${ planned.order }/${ plan.length } ${ planned.id }: ${ what }`;
                let performed: PerformedRun;
                let requested: number;
                try {
                    const before = agentRequests(server);
                    performed = await runs.perform(planned, found, specs.projects.get(found.definition.project)!, project, server.urls);
                    requested = agentRequests(server) - before;
                    const problems = untestedBecause(performed, found.definition.apis.length > 0 ? requested : undefined);
                    const others = performed.sandboxDenials.filter(denial => ! denial.keepsChecksFromRunning());
                    if (problems.length > 0) {
                        untested.push({ id: planned.id, what, problems });
                    }
                    if (others.length > 0) {
                        refused.push({ id: planned.id, what, denials: others });
                    }
                    const tested = performed.testCommands.length > 0;
                    if (! tested) {
                        notTested.push({ id: planned.id, what });
                    }
                    const elsewhere = performed.testsSentTo;
                    if (elsewhere.length > 0) {
                        sentElsewhere.push({ id: planned.id, what, hosts: elsewhere });
                    }
                    log(`${ ran }, exit ${ performed.exitCode }${ performed.timedOut ? ', timed out' : '' }, ${ Math.round(performed.durationMs / 1000) } s${
                        problems.length > 0 ? `, but ${ problems.join(', and ') }` : '' }${ tested ? '' : ", and it didn't run the project's tests" }${
                        elsewhere.length > 0 ? `, and it sent its tests to ${ elsewhere.join(', ') }, which its sandbox blocked` : '' }${
                        others.length > 0 ? `, and its sandbox refused other commands: ${ said(others) }` : '' }`);
                }
                catch (error) {
                    const why = whyOf(error as Error & { stderr?: unknown });
                    failed.push({ id: planned.id, why });
                    log(`${ ran }, couldn't be run: ${ why }`);
                    continue;
                }
                try {
                    const record = await scoring.score(planned, found, specs.projects.get(found.definition.project)!, performed, server, requested);
                    const applicable = record.verdicts.filter(({ verdict }) => verdict !== 'n/a');
                    if (record.loading.unshipped.length > 0) {
                        unshipped.push({ id: planned.id, case: planned.case, files: record.loading.unshipped });
                    }
                    log(`${ ran }, scored: ${ record.outcome }, its loading ${ record.loading.verdict }, and ${ applicable.filter(({ verdict }) => verdict === 'pass').length } of the ${ applicable.length } rules that apply to its change passed${
                        record.trace?.streamCutOff ? ', from a stream cut off at its last line' : '' }`);
                }
                catch (error) {
                    if (error instanceof StopsTheEvaluation) {
                        log(`${ ran }, stopped the evaluation: ${ error.message }`);
                        const left = plan.length - planned.order;
                        throw new StopsTheEvaluation(`${ error.message }${ left > 0 ? `; ${ left } of ${ counted(plan.length, 'run') } ${ left === 1 ? "wasn't" : "weren't" } started` : '' }`, { cause: error });
                    }
                    const why = whyOf(error as Error & { stderr?: unknown });
                    unscored.push({ id: planned.id, why });
                    log(`${ ran }, couldn't be scored: ${ why }`);
                }
            }
        });
    }
    catch (error) {
        if (error instanceof StopsTheEvaluation) {
            const reports = concluded();
            summarised();
            throw new StopsTheEvaluation(`${ error.message }${ reports.length > 0 ? `; and of the runs it tried, ${ reports.join('; ') }` : '' }`, { cause: error });
        }
        summarised();
        throw error;
    }
    const reports = concluded();
    const unsummarised = summarised();
    // results without a summary aren't complete, whatever their runs did
    if (unsummarised !== undefined) {
        reports.push(unsummarised);
    }
    if (reports.length > 0) {
        throw new Error(reports.join('; '));
    }
}

/** How many of what a run's sandbox refused its shell commands the harness names */
const SAID_DENIALS = 3;

/** The first SAID_DENIALS of `denials`, by their lines, and how many more there were */
const said = (denials: readonly SandboxDenial[]) => `${ denials.slice(0, SAID_DENIALS).join(' | ') }${ denials.length > SAID_DENIALS ? `, and ${ denials.length - SAID_DENIALS } more` : '' }`;

/**
 * Why a run couldn't run the project's tests, which its results wouldn't show: it ran them, but none of them made any
 * of the `requests` of the local API server a case that names an API expects of them, so its environment kept them
 * from reaching it, and its sandbox refused its tests or type check, such as a read of node's installation. A run
 * whose agent didn't run the tests isn't one: it's the agent's choice. Nor is one whose agent sent its tests to another
 * host, which the sandbox blocked, as it should. `requests` is undefined for a case that names no
 * API.
 */
function untestedBecause(performed: PerformedRun, requests: number | undefined): string[] {
    const checks = performed.sandboxDenials.filter(denial => denial.keepsChecksFromRunning());
    return [
        ...requests === 0 && performed.testCommands.length > 0 && performed.testsSentTo.length === 0 ? [ "it ran, or tried to run, the project's tests, and they made no request of the local API server" ] : [],
        ...checks.length === 0 ? [] : [ `its sandbox refused the project's tests or type check: ${ said(checks) }` ],
    ];
}

/**
 * The TMPDIR of the run with ID `id`, in the system's temporary directory, `system`, rather than in --work, whose path
 * is long enough that a socket's in it would be longer than the 104 bytes macOS allows
 */
export function runTemporaryDirectory(system: string, id: string): string {
    return join(system, `skill-layouts-${ id }`);
}

/** `items`, as a sentence lists them: a, b and c */
const andJoined = (items: readonly string[]) => items.length < 2 ? items.join('') : `${ items.slice(0, -1).join(', ') } and ${ items.at(-1) }`;

/** What run says as it installs the packages into the template, with the skills the packages' `skillDirectories` hold */
export function installingSaid(template: { directory: string, commit: string }, skillDirectories: readonly string[]): string {
    const into = `installing the packages into a copy of ${ template.directory }, at ${ template.commit }`;
    return skillDirectories.length === 0
        ? `${ into }: none of them ships a skill`
        : `${ into }, with the skills ${ andJoined(skillDirectories.map(directory => basename(dirname(directory)))) } ${ skillDirectories.length === 1 ? 'ships' : 'ship' }`;
}

/** The project with the skills: the packages packed from the clone, installed into a copy of the template, and their skills linked */
export function preparedWithSkills(args: Pick<RunArguments, 'serenityJs' | 'work'>, log: (message: string) => void) {
    return (template: { directory: string, commit: string }, savedLockfile: string): string => {
        checkTemplateCommit(template.directory, template.commit);
        log(`packing the packages in ${ args.serenityJs }`);
        const packed = packPackages(args.serenityJs, args.work);
        const skillDirectories = shippedSkillDirectories(args.serenityJs);
        log(installingSaid(template, skillDirectories));
        return prepareProject(template, packed.tarballs, args.work, savedLockfile, { name: 'with-skills', skillDirectories });
    };
}

interface Options {
    'specs': string;
    'serenity-js': string;
    'out'?: string;
    'template'?: string;
    'work'?: string;
    'agents': string;
    'repeats': number;
    'cases'?: string;
}

/** A list of names, given as a,b,c */
const listOf = (value: string) => value.split(',').map(item => item.trim()).filter(Boolean);

/**
 * The run command, which resolves the directories it's given against `cwd`, and gives them to `handler`. Without
 * --out, the results go in skill-layouts/target/<when>/, named by `now`.
 */
export function runCommand(cwd: string, now: () => Date, handler: (args: RunArguments) => Promise<void>): CommandModule<object, Options> {
    return {
        command: 'run <specs>',
        describe: "Runs the agents on the specs directory's cases, and saves each run's stream, log and diff",
        builder: yargs => yargs
            .positional('specs', { type: 'string', demandOption: true, describe: 'The specs directory' })
            .option('serenity-js', { type: 'string', demandOption: true, requiresArg: true, describe: 'A compiled clone of serenity-js/serenity-js, whose packages the runs install' })
            .option('agents', { type: 'string', default: AGENTS.join(','), requiresArg: true, describe: `The agents to run, of ${ AGENTS.join(', ') }` })
            .option('repeats', { type: 'number', default: 1, requiresArg: true, describe: 'How many times each agent runs each case' })
            .option('cases', { type: 'string', requiresArg: true, describe: 'The cases to run, by name, as a,b; by default, every case' })
            .option('out', { type: 'string', requiresArg: true, describe: 'Where the results go; by default, skill-layouts/target/<date and time>' })
            .option('template', { type: 'string', requiresArg: true, describe: 'A clone of the template the projects start from; by default, serenity-js-mocha-template next to the serenity-js clone' })
            .option('work', { type: 'string', requiresArg: true, describe: "Where the project and the runs' working copies and homes go; by default, a directory of its own in the system's temporary directory" })
            .check(notEmpty('specs', 'serenity-js', 'out', 'template', 'work'))
            .check(argv => {
                const unknown = listOf(argv.agents).filter(agent => ! (AGENTS as readonly string[]).includes(agent));
                if (unknown.length > 0 || listOf(argv.agents).length === 0) {
                    throw new Error(`--agents names ${ unknown.join(', ') || 'none' }, not of ${ AGENTS.join(', ') }`);
                }
                if (argv.cases !== undefined && listOf(argv.cases).length === 0) {
                    throw new Error('--cases names none: give it the cases to run, as a,b');
                }
                if (! Number.isInteger(argv.repeats) || argv.repeats < 1) {
                    throw new Error(`--repeats is ${ argv.repeats }, not a whole number, 1 or more`);
                }
                return true;
            }),
        handler: argv => {
            const serenityJs = resolve(cwd, argv['serenity-js']);
            const when = now().toISOString().replace(/[:.]/g, '-');
            return handler({
                specs: resolve(cwd, argv.specs),
                serenityJs,
                out: resolve(cwd, argv.out ?? join(evalRoot, 'target', when)),
                template: resolve(cwd, argv.template ?? join(dirname(serenityJs), 'serenity-js-mocha-template')),
                // a directory of its own, so that another run, or check-references, doesn't replace the tarballs and
                // the project its runs start from
                work: resolve(cwd, argv.work ?? join(tmpdir(), 'skill-layouts', `run-${ when }`)),
                agents: [ ...new Set(listOf(argv.agents)) ] as Agent[],
                repeats: argv.repeats,
                cases: argv.cases === undefined ? undefined : [ ...new Set(listOf(argv.cases)) ],
            });
        },
    };
}

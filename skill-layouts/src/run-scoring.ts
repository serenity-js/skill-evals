// A run's scoring, once its agent has finished: what its stream says the agent did, whether its code compiles and
// passes the project's tests, as the harness's own sandboxed tsc and npm test say, whether it read the skill files
// its case needs, and each pattern rule's verdict on what it changed. Its record is the run's result.json.
import type { PerformedRun } from './agent-runs.ts';
import { adapterOf, type Agent } from './agents/index.ts';
import type { ApiServerUrls, ServerRequest } from './api-server.ts';
import type { CaseProjects, CheckCommand, CheckResult } from './case-references.ts';
import type { Filesystem } from './filesystem.ts';
import type { InstalledSkills } from './installed-skills.ts';
import { scoreReads } from './loading.ts';
import { agentFailureOf, exitedWithError, outcomeOf, probesFor } from './outcome.ts';
import type { ResultsDirectory } from './results/results-directory.ts';
import type { PlannedRun, RunRecord } from './results/schemas.ts';
import type { Rule } from './rules.ts';
import { modelProblem } from './runs.ts';
import type { SkillDirectories } from './skill-directories.ts';
import type { Case, Project } from './specs.ts';
import type { Trace } from './streams.ts';
import type { WorkingCopy } from './working-copy-paths.ts';

/**
 * What stops every run, not only the one being scored: the local API server no longer answering, which every later
 * run's tests would fail for too, or an agent answering with another model than the one config.json pins
 */
export class StopsTheEvaluation extends Error {
    override readonly name = 'StopsTheEvaluation';
}

export interface RunScoringDependencies {
    /** Finds the project's directories in a working copy, to empty before the checks */
    projects: Pick<CaseProjects, 'directoriesIn'>;
    filesystem: Pick<Filesystem, 'readFile' | 'writeFile' | 'remove'>;
    /** Runs tsc and npm test, sandboxed, without credentials */
    checks: CheckCommand;
    /** The URLs of `probes` that get no answer */
    probe: (probes: string[]) => Promise<string[]>;
    results: ResultsDirectory;
    /** The model each agent is pinned to, as config.json has it */
    models: Readonly<Record<Agent, string>>;
    /** Where skills are kept, which the streams' reads of skill files are told by */
    skills: SkillDirectories;
    /** The specs directory's rules; those with patterns are scored */
    rules: readonly Rule[];
    testTimeoutMinutes: number;
    /** What an agent's CLI says its version is, for a stream that doesn't say */
    versionOf: (agent: Agent) => string;
    /** The skills the prepared project's packages ship, which a case's loading is scored against */
    installed: Pick<InstalledSkills, 'missingOf'>;
}

/** The local API server, as a run's scoring uses it: its URLs, which the probes are made of, and the requests it logged */
export interface ScoringServer {
    urls: ApiServerUrls;
    requests(): ServerRequest[];
}

export class RunScoring {

    private readonly dependencies: RunScoringDependencies;

    constructor(dependencies: RunScoringDependencies) {
        this.dependencies = dependencies;
    }

    /**
     * Scores `performed`, the planned run of `found`, its case, on `project`, and saves its record, its reply, and
     * its checks' logs. `agentRequests` is how many requests the local API server, `server`, got while the agent ran.
     * Throws StopsTheEvaluation when the stream names another model than the pinned one, or the server doesn't answer
     * the harness's probe; and another error when the stream isn't one the agent's adapter reads.
     */
    async score(planned: PlannedRun, found: Case, project: Project, performed: PerformedRun, server: ScoringServer, agentRequests: number): Promise<RunRecord> {
        const { filesystem, results, models, rules, versionOf } = this.dependencies;
        const files = results.run(planned.id);

        // the stream first: another model stops the scoring before the checks run, and nothing of the run's is saved
        const { trace, unreadable } = this.streamOf(planned, performed, files);
        const model = trace && modelProblem(models[planned.agent], trace.models);
        if (model?.stop) {
            throw new StopsTheEvaluation(`run ${ planned.id }: ${ model.stop }`);
        }

        const before = server.requests().length;
        const { tsc, test } = await this.checked(planned, found, project, performed.workingCopy, files, server.urls);
        const checks = server.requests().slice(before).filter(request => ! request.probe).length;

        const agentFailure = trace
            ? agentFailureOf({ exitCode: performed.exitCode, timedOut: performed.timedOut, completedToolCalls: trace.completedToolCalls })
            : `${ performed.timedOut ? 'the timeout stopped the agent, and it' : `${ exitedWithError(performed) }, and` } left a stream that couldn't be read: ${ unreadable }; see ${ files.agentLog }`;

        const record: RunRecord = {
            id: planned.id, agent: planned.agent, case: planned.case, repeat: planned.repeat,
            outcome: outcomeOf({ tsc, test, networkFailure: false, agentFailure }),
            agentFailure: agentFailure ?? null,
            agentExitCode: performed.exitCode, timedOut: performed.timedOut, durationMs: performed.durationMs,
            tsc: { exitCode: tsc.exitCode }, test: { exitCode: test.exitCode }, testAttempts: 1, unreachable: [],
            trace: trace && {
                agentVersion: trace.agentVersion || versionOf(planned.agent),
                models: trace.models, modelAnswered: trace.modelAnswered, modelUnreported: model!.unreported,
                autoMode: trace.autoMode ?? null,
                completedToolCalls: trace.completedToolCalls, shellCommands: trace.shellCommands, skillReads: trace.skillReads,
                streamCutOff: trace.cutOff,
            },
            usage: {
                credits: trace?.credits ?? null, premiumRequests: trace?.premiumRequests ?? null, nanoAiu: trace?.totalNanoAiu ?? null,
                costUsd: trace?.costUsd ?? null, tokens: trace?.tokensReported ? trace.tokens : null,
            },
            loading: this.loadingOf(found, trace),
            verdicts: rules.flatMap(rule => rule.patterns ? [ { rule: rule.name, verdict: rule.patterns.verdictOn(performed.change) } ] : [])
                .map(({ rule, verdict }) => ({ rule, verdict: verdict.verdict.name, evidence: [ ...verdict.evidence ] })),
            environment: {
                agent: [ ...performed.environment ],
                checksSandboxed: tsc.sandboxed === true && test.sandboxed === true,
                serverRequests: { agent: agentRequests, checks },
                testsSentTo: [ ...performed.testsSentTo ],
            },
        };
        filesystem.writeFile(files.reply, trace?.reply ? `${ trace.reply }\n` : '');
        results.saveResult(record);
        return record;
    }

    /**
     * What the agent's stream says it did, or, when the stream can't be read, why not. That's only so for an agent that
     * exited with an error, or that the timeout stopped, which is an agent failure: one that exited with 0 and left a
     * stream its adapter can't read, or none, is a run that can't be scored, which this throws for.
     */
    private streamOf(planned: PlannedRun, performed: PerformedRun, files: { stream: string }): { trace: Trace, unreadable: undefined } | { trace: null, unreadable: string } {
        const { filesystem, skills } = this.dependencies;
        const stream = filesystem.readFile(files.stream);
        try {
            if (stream === undefined) {
                throw new Error(`the agent left no stream, in ${ files.stream }`);
            }
            return { trace: adapterOf(planned.agent).parseStream(stream, { timedOut: performed.timedOut, skills }), unreadable: undefined };
        }
        catch (error) {
            if (performed.exitCode === 0 && ! performed.timedOut) {
                throw error;
            }
            return { trace: null, unreadable: (error as Error).message };
        }
    }

    /**
     * Whether the run read the skill files its case needs: n/a when the packages don't ship one of them, which it
     * couldn't have read, and when its stream couldn't be read, which says nothing of what it read
     */
    private loadingOf(found: Case, trace: Trace | null): RunRecord['loading'] {
        const loading = scoreReads(found.skillFiles(), trace?.skillReads ?? []);
        const unshipped = this.dependencies.installed.missingOf(found.definition.skills);
        const { needed, read, missing } = loading;
        if (! trace) {
            return { verdict: 'n/a', why: "the agent's stream couldn't be read, so it says nothing of the skill files it read", needed, read, missing: [], unshipped };
        }
        if (unshipped.length > 0) {
            return { verdict: 'n/a', why: `the packages don't ship ${ unshipped.join(', ') }, which the case needs`, needed, read, missing, unshipped };
        }
        return {
            verdict: loading.right ? 'pass' : 'fail',
            why: missing.length > 0 ? `didn't read ${ missing.join(', ') }` : loading.right ? 'read every skill file the case needs' : 'read a skill file, though the case needs none',
            needed, read, missing, unshipped,
        };
    }

    /**
     * tsc, then npm test, in the run's working copy, with the project's directories emptied first, so that nothing the
     * agent's own test runs left there can make a scenario pass. It refuses a working copy the agent moved, and a
     * directory of the project's that leads out of it. When npm test fails, the harness probes the APIs the case calls
     * on the local API server, which stops the evaluation when one doesn't answer.
     */
    private async checked(planned: PlannedRun, found: Case, project: Project, workingCopy: WorkingCopy, files: { tscLog: string, testLog: string }, urls: ApiServerUrls): Promise<{ tsc: CheckResult, test: CheckResult }> {
        const { projects, filesystem, checks, probe, testTimeoutMinutes } = this.dependencies;
        const directories = project.definition.directories ?? {};
        workingCopy.refuseMoved();
        for (const each of projects.directoriesIn(workingCopy, project)) {
            each.emptyWith(path => filesystem.remove(path));
        }
        const directory = workingCopy.root;
        // the sandbox opens the working copy's real path as it was before the agent ran, not as it resolves when a check
        // starts, which a process a check left behind could have changed since the working copy was last refused
        const options = (logFile: string) => ({ cwd: directory, logFile, timeoutMinutes: testTimeoutMinutes, directories, realDirectory: workingCopy.real });
        // each check runs the agent's code, which could replace the working copy with a link, so it's refused before
        // each, and after the last, rather than have the checks' sandbox open what the link leads to
        const tsc = checks('npx', [ 'tsc', '--noEmit' ], options(files.tscLog));
        workingCopy.refuseMoved();
        const test = checks('npm', [ 'test' ], options(files.testLog));
        workingCopy.refuseMoved();
        const down = test.exitCode === 0 ? [] : await probe(probesFor(found.definition.apis, urls));
        if (down.length > 0) {
            throw new StopsTheEvaluation(`run ${ planned.id }: the local API server doesn't answer: ${ down.join(', ') }`);
        }
        return { tsc, test };
    }
}

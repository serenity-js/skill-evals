// An agent's run on a case: a working copy of the prepared project, with the case's project laid over it and
// committed, the agent started in it with homes of its own and the run's environment, and what it left: its stream,
// its log, and the diff of what it changed since the run started.
import { adapterOf, type Agent, type AgentHomes } from './agents/index.ts';
import { type ApiServerUrls, fillInUrls } from './api-server.ts';
import type { CaseProjects } from './case-references.ts';
import type { Finished } from './child-processes.ts';
import type { Filesystem } from './filesystem.ts';
import type { ResultsDirectory } from './results/results-directory.ts';
import type { PlannedRun } from './results/schemas.ts';
import { RunEnvironment } from './run-environment.ts';
import { exclusionsOf, type RunRepository } from './run-repository.ts';
import type { Case, Project } from './specs.ts';
import type { Work } from './work.ts';

/** Starts an agent's command, with its output in files, and stops it when it runs out of time, as spawnWithTimeout does */
export type StartAgent = (
    command: string,
    args: string[],
    options: { cwd: string, env: NodeJS.ProcessEnv, stdout: string, stderr: string, timeoutMs: number },
) => Promise<Finished>;

/** How an agent's run went, as the harness saw it */
export interface PerformedRun extends Finished {
    readonly id: string;
    /** The names of the variables the agent's environment held, sorted, without their values, for the run's record */
    readonly environment: readonly string[];
}

export interface AgentRunsDependencies {
    projects: CaseProjects;
    filesystem: Pick<Filesystem, 'remove' | 'makeDirectory' | 'writeFile'>;
    /** Copies the prepared project, with its node_modules, keeping its links as they are */
    copyProject: (from: string, to: string) => void;
    repository: RunRepository;
    /** Empty homes for a run, in `directory`, with npm's cache, which every run shares, in `npmCache` */
    prepareHomes: (directory: string, npmCache: string) => AgentHomes;
    startAgent: StartAgent;
    work: Work;
    results: ResultsDirectory;
    /** The model each agent is pinned to, as config.json has it */
    models: Readonly<Record<Agent, string>>;
    runTimeoutMinutes: number;
    /** The environment the harness runs in, whose basics and credentials the agents get some of */
    host: NodeJS.ProcessEnv;
}

export class AgentRuns {

    private readonly dependencies: AgentRunsDependencies;

    constructor(dependencies: AgentRunsDependencies) {
        this.dependencies = dependencies;
    }

    /**
     * Runs the planned run's agent on `found`, its case, in a copy of `prepared`, the project with the packages
     * installed, with `project` laid over it, and the local API server's `urls` filled in. Saves the agent's stream,
     * its log and the run's diff in the run's results.
     */
    async perform(planned: PlannedRun, found: Case, project: Project, prepared: string, urls: ApiServerUrls): Promise<PerformedRun> {
        const { projects, filesystem, copyProject, repository, prepareHomes, startAgent, work, results, models, runTimeoutMinutes, host } = this.dependencies;

        const directory = work.run(planned.id);
        filesystem.remove(directory);
        copyProject(prepared, directory);
        projects.layOver(projects.at(directory), project, urls);
        const start = repository.start(directory, exclusionsOf(project.definition));

        const homes = prepareHomes(work.homes(planned.id), work.npmCache);
        const env = RunEnvironment.of(directory, project.definition.directories ?? {}).forAgent(planned.agent, homes, host);
        const { command, args } = adapterOf(planned.agent).command(models[planned.agent], fillInUrls(found.prompt, urls));

        const files = results.run(planned.id);
        filesystem.makeDirectory(files.directory);
        // what the agent changed is saved however its run ended, such as with its output lost; when the diff is refused
        // too, the error says why, and why the agent's run failed
        const finished = await startAgent(command, args, { cwd: directory, env, stdout: files.stream, stderr: files.agentLog, timeoutMs: runTimeoutMinutes * 60_000 })
            .catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
        try {
            filesystem.writeFile(files.diff, repository.diffSince(directory, start));
        }
        catch (error) {
            if (finished instanceof Error) {
                throw new Error(`${ (error as Error).message }; and the agent's run failed: ${ finished.message }`, { cause: finished });
            }
            throw error;
        }
        if (finished instanceof Error) {
            throw finished;
        }
        return { id: planned.id, ...finished, environment: Object.keys(env).sort() };
    }
}

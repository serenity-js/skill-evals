// The reference solutions of a specs directory's cases, and the check that each one works: in its case's starting
// project, the template's project with the project's fixture and replacements, tsc and npm test pass; and with its
// expected value made wrong, as its one `// wrong:` marker says, tsc still passes, and npm test fails. A case without a
// marker is only checked to pass, as the control is. This is references.ts's check, from cases/ and projects/ rather
// than requests.json and fixtures/.
import { join } from 'node:path';

import type { ApiServerUrls } from './api-server.ts';
import type { SourceFile } from './conventions.ts';
import type { Filesystem } from './judging/filesystem.ts';
import type { CommandResult } from './outcome.ts';
import { madeWrong, markersIn } from './references.ts';
import { fillInUrls } from './requests.ts';
import type { Results } from './results.ts';
import type { Case, Project } from './specs.ts';
import type { Work } from './work.ts';

/** tsc or npm test, in `cwd`, logged to `logFile`, with the project's `directories` in its environment */
export type CheckCommand = (
    command: string,
    args: string[],
    options: { cwd: string, logFile: string, timeoutMinutes: number, directories: Record<string, string> },
) => Pick<CommandResult, 'exitCode' | 'log'>;

/** Lays a specs directory's project over its template: its fixture, then its replacements. */
export class CaseProjects {

    private readonly filesystem: Pick<Filesystem, 'copy' | 'readFile' | 'writeFile'>;

    constructor(filesystem: Pick<Filesystem, 'copy' | 'readFile' | 'writeFile'>) {
        this.filesystem = filesystem;
    }

    /**
     * Copies the project's fixture over `directory`, which holds its template, then makes its replacements, with the
     * local API server's URLs filled in. It refuses a replacement whose file, or text, isn't there.
     */
    layOver(directory: string, project: Project, urls: ApiServerUrls): void {
        if (project.fixture) {
            this.filesystem.copy(project.fixture, directory);
        }
        for (const file of project.replacedFiles) {
            const content = this.filesystem.readFile(join(directory, file));
            if (content === undefined) {
                throw new Error(`${ project.shown }/project.json: replacements name ${ file }, which the project doesn't have`);
            }
            this.filesystem.writeFile(join(directory, file), project.replaced(file, content, urls));
        }
    }
}

/** How a case's reference did: it passes, and fails with its expected value made wrong, or passes, having none; or what failed. */
export class CaseReferenceCheck {

    static passed(name: string, { madeWrong }: { madeWrong: boolean }): CaseReferenceCheck {
        return new CaseReferenceCheck(name, true, madeWrong, undefined);
    }

    static failed(name: string, problem: string): CaseReferenceCheck {
        return new CaseReferenceCheck(name, false, false, problem);
    }

    readonly name: string;
    readonly ok: boolean;
    /** Whether it was also checked with its expected value made wrong */
    readonly madeWrong: boolean;
    readonly problem: string | undefined;

    private constructor(name: string, ok: boolean, madeWrong: boolean, problem: string | undefined) {
        this.name = name;
        this.ok = ok;
        this.madeWrong = madeWrong;
        this.problem = problem;
    }

    /** One line, as --check-references prints it */
    toString(): string {
        if (! this.ok) {
            return `${ this.name }: FAILED: ${ this.problem }`;
        }
        return this.madeWrong
            ? `${ this.name }: ok: passes, and fails with its expected value made wrong`
            : `${ this.name }: ok: passes; it has no expected value to make wrong`;
    }

    toJSON(): { case: string, ok: boolean, madeWrong: boolean, problem?: string } {
        return { case: this.name, ok: this.ok, madeWrong: this.madeWrong, ...(this.problem === undefined ? {} : { problem: this.problem }) };
    }
}

/** What CaseReferenceChecks works with. */
export interface CaseReferenceChecksDependencies {
    projects: CaseProjects;
    filesystem: Pick<Filesystem, 'remove' | 'makeDirectory' | 'writeFile'>;
    /** Copies the template's project, with its node_modules, links and all */
    copyProject: (from: string, to: string) => void;
    /** The files of a case's expected/, by their paths in it */
    filesIn: (directory: string) => SourceFile[];
    /** Runs tsc and npm test, sandboxed as the evaluation's checks are */
    command: CheckCommand;
    /** Where each case's working copy goes: `<work>/references/<case>` */
    work: Pick<Work, 'reference'>;
    /** Where each case's logs go: `<results>/<case>` */
    results: Pick<Results, 'referenceLogs'>;
    testTimeoutMinutes: number;
}

/** Checks the references of a specs directory's cases, each in a working copy of its own. */
export class CaseReferenceChecks {

    private readonly dependencies: CaseReferenceChecksDependencies;

    constructor(dependencies: CaseReferenceChecksDependencies) {
        this.dependencies = dependencies;
    }

    /**
     * Checks the case's reference, in a copy of `template`, the template's project with the packages installed, with
     * `project` laid over it, and the reference over that, with `urls` filled in.
     */
    async check(found: Case, project: Project, template: string, urls: ApiServerUrls): Promise<CaseReferenceCheck> {
        const { projects, filesystem, copyProject, filesIn, work, results } = this.dependencies;
        const logs = results.referenceLogs(found.name);
        const log = (name: string) => join(logs, name);

        const files = new Map(filesIn(found.expected).map(file => [ file.path, fillInUrls(file.content, urls) ]));
        let wrong: Map<string, string> | undefined;
        try {
            wrong = markersIn(files).length === 0 ? undefined : madeWrong(files);
        }
        catch (error) {
            return CaseReferenceCheck.failed(found.name, (error as Error).message);
        }

        const directory = work.reference(found.name);
        filesystem.remove(directory);
        filesystem.makeDirectory(logs);
        for (const name of [ 'tsc.log', 'test.log', 'tsc.wrong.log', 'test.wrong.log' ]) {
            filesystem.remove(log(name));
        }
        copyProject(template, directory);
        try {
            projects.layOver(directory, project, urls);
        }
        catch (error) {
            return CaseReferenceCheck.failed(found.name, (error as Error).message);
        }
        this.write(directory, files);

        const right = this.checks(directory, project, log, '');
        if (right.tsc !== 0) {
            return CaseReferenceCheck.failed(found.name, `tsc fails, see ${ log('tsc.log') }`);
        }
        if (right.test !== 0) {
            return CaseReferenceCheck.failed(found.name, `npm test fails, see ${ log('test.log') }`);
        }
        if (! wrong) {
            return CaseReferenceCheck.passed(found.name, { madeWrong: false });
        }

        this.write(directory, wrong);
        const madeWrongChecks = this.checks(directory, project, log, '.wrong');
        if (madeWrongChecks.tsc !== 0) {
            return CaseReferenceCheck.failed(found.name, `tsc fails with its expected value made wrong, see ${ log('tsc.wrong.log') }`);
        }
        if (madeWrongChecks.test === 0) {
            return CaseReferenceCheck.failed(found.name, `npm test still passes with its expected value made wrong, see ${ log('test.wrong.log') }`);
        }
        return CaseReferenceCheck.passed(found.name, { madeWrong: true });
    }

    private write(directory: string, files: ReadonlyMap<string, string>): void {
        for (const [ path, content ] of files) {
            this.dependencies.filesystem.writeFile(join(directory, path), content);
        }
    }

    /**
     * tsc, then npm test when tsc passes, with the project's directories emptied first, so that a file an earlier
     * npm test left can't make a scenario pass
     */
    private checks(directory: string, project: Project, log: (name: string) => string, suffix: string): { tsc: number, test: number | undefined } {
        const { command, filesystem, testTimeoutMinutes } = this.dependencies;
        const directories = project.definition.directories ?? {};
        for (const path of Object.values(directories)) {
            filesystem.remove(join(directory, path));
        }
        const options = (name: string) => ({ cwd: directory, logFile: log(`${ name }${ suffix }.log`), timeoutMinutes: testTimeoutMinutes, directories });
        const tsc = command('npx', [ 'tsc', '--noEmit' ], options('tsc')).exitCode;
        return { tsc, test: tsc === 0 ? command('npm', [ 'test' ], options('test')).exitCode : undefined };
    }
}

// pnpm run eval:skill-layouts -- --check-references --specs <dir> --serenity-js <clone> --out <dir> [--template <dir>] [--work <dir>] [--unsandboxed]
// pnpm run eval:skill-layouts -- --validate --specs <dir>
//
// Checks a specs directory, and the reference solutions of its cases.
import { cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { ensurePortFree, withApiServer } from './api-server.ts';
import { CaseProjects, type CaseReferenceCheck, CaseReferenceChecks, ReferenceResults } from './case-references.ts';
import { run } from './child-processes.ts';
import { type Config, loadConfig } from './config.ts';
import { nodeFilesystem } from './filesystem.ts';
import { checkTemplateCommit, packPackages, prepareProject, withoutSkills } from './project.ts';
import { filesIn, gitDirectoryDiff } from './rules.ts';
import { type CheckOptions, resultOf } from './runs.ts';
import { checksSandbox } from './sandbox.ts';
import { Specs } from './specs.ts';
import { Work } from './work.ts';
import { WorkingCopyPaths } from './working-copy-paths.ts';

export interface Arguments {
    serenityJs: string;
    template: string;
    /** Where the results go, such as `<out>/check-references` */
    out: string;
    /** Where the projects and the working copies go, outside any repository */
    work: string;
    /** Only check that every case's reference solution, of the specs directory, passes, and fails with its expected value made wrong */
    checkReferencesOnly: boolean;
    /** Run tsc and npm test without a sandbox where sandbox-exec isn't available, rather than refuse to */
    unsandboxed: boolean;
    /** Only check the specs directory, and list everything that's wrong with it */
    validateOnly: boolean;
    /** The specs directory --validate checks, or whose cases' references --check-references checks */
    specs: string | undefined;
}

const USAGE = 'usage: eval:skill-layouts --check-references --specs <dir> --serenity-js <clone> --out <dir> [--template <dir>] [--work <dir>] [--unsandboxed]\n'
    + '       eval:skill-layouts --validate --specs <dir>';

export function parseArguments(argv: string[], cwd: string): Arguments {
    const options = new Map<string, string>();
    const flags = new Set<string>();
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        if ([ '--check-references', '--unsandboxed', '--validate' ].includes(argument)) {
            flags.add(argument);
        }
        else if ([ '--serenity-js', '--template', '--out', '--work', '--specs' ].includes(argument) && argv[index + 1] && ! argv[index + 1].startsWith('--')) {
            options.set(argument, argv[++index]);
        }
        else if (argument !== '--') {
            throw new Error(USAGE);
        }
    }

    const checkReferencesOnly = flags.has('--check-references');
    const validateOnly = flags.has('--validate');
    const specs = options.get('--specs');
    if (specs !== undefined && ! validateOnly && ! checkReferencesOnly) {
        throw new Error(`--specs <dir> goes with --validate or --check-references: the specs directory to check, or whose cases' references to check\n${ USAGE }`);
    }
    // there's one command to give, and nothing to do without one
    if ([ checkReferencesOnly, validateOnly ].filter(Boolean).length !== 1) {
        throw new Error(USAGE);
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
 * Checks the references of every case of a specs directory: each in its project, the template at the projects' commit
 * with the packages installed without their skills, the project's fixture and its replacements, with a local API
 * server of its own. It refuses specs that aren't valid, and specs whose projects start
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
    const store = ReferenceResults.in(args.out);
    mkdirSync(store.directory, { recursive: true });

    log(`packing the packages in ${ args.serenityJs }`);
    const packed = packPackages(args.serenityJs, args.work);
    log(`installing the packages, without their skills, into a copy of ${ args.template }, at ${ commit }`);
    const project = prepareProject({ directory: args.template, commit }, withoutSkills(packed, args.work), args.work, store.savedLockfile);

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
        else {
            await checkReferences(args);
        }
    }
    catch (error) {
        console.error(`eval:skill-layouts: ${ (error as Error).message }`);
        process.exitCode = 1;
    }
}

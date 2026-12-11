// What a results directory's runs evaluated, as its conditions.json has it: the packages, as the clone they were
// packed from and the lockfile that installed them have them, the skills they ship, the specs, the template, the
// local API server and the agents. Two results directories compare only where their conditions say what differs.
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';

import type { Agent } from './agents/index.ts';
import type { Filesystem } from './filesystem.ts';
import { Conditions } from './results/schemas.ts';
import { validated } from './schemas/problems.ts';
import type { Specs } from './specs.ts';

export interface RunConditionsDependencies {
    /** The user's home directory, which a clone in it is named relative to, so the results name nobody */
    home: string;
    /** The commit a directory is at, as git's commitOf has it, or undefined when it's in no repository */
    commitOf: (directory: string, revision?: string) => string | undefined;
    /** A SHA-256 of a file, or of a directory's files, as tree.ts' hashOf has it */
    hashOf: (path: string) => string;
    filesystem: Pick<Filesystem, 'readFile'>;
}

/** What the runs of one results directory evaluated */
export interface Evaluated {
    /** The serenity-js clone the packages were packed from */
    clone: string;
    /** The commit the clone was at as they were packed */
    cloneCommit: string;
    specs: Specs;
    /** The specs' cases the runs ran */
    cases: readonly string[];
    template: { repository: string, commit: string };
    /** The lockfile saved for the template's projects, by the template's name */
    lockfile: { template: string, path: string };
    /** The skills/ directories the packages ship, in the clone, whether or not this condition's project installed them */
    skillDirectories: readonly string[];
    /** Whether the packages shipped their skills, or were repacked without them, for the condition without skills */
    skillsShipped: boolean;
    port: number;
    agents: Partial<Record<Agent, { model: string, version: string }>>;
}

export class RunConditions {

    private readonly dependencies: RunConditionsDependencies;

    constructor(dependencies: RunConditionsDependencies) {
        this.dependencies = dependencies;
    }

    /** Why `clone` can't be named in conditions.json: it's at no commit, which names the packages */
    checkoutProblems(clone: string): string[] {
        return this.dependencies.commitOf(clone) === undefined ? [ `--serenity-js is ${ clone }, which isn't a clone at a commit: conditions.json names the commit the packages were packed from` ] : [];
    }

    /** conditions.json, for runs that evaluated `evaluated`; it throws for a lockfile that isn't there */
    of(evaluated: Evaluated): Conditions {
        const { commitOf, hashOf } = this.dependencies;
        // in the home directory, by its path in it, so the results name nobody; outside it, as it is
        const clone = this.pathInHome(evaluated.clone) ?? evaluated.clone;
        const rules = hashOf(join(evaluated.specs.directory, 'rules'));
        const requests = evaluated.specs.requestHashes(hashOf);
        // as the harness reads it back, so that it never writes conditions it would refuse to compare
        return validated(Conditions, {
            packages: {
                kind: 'checkouts',
                checkouts: [ { path: clone, commit: evaluated.cloneCommit } ],
                tarballs: this.tarballsOf(evaluated.lockfile.path),
            },
            skills: { shipped: evaluated.skillsShipped, hash: this.skillsHashOf(evaluated.clone, evaluated.skillDirectories) },
            specs: {
                commit: commitOf(evaluated.specs.directory) ?? null,
                cases: Object.fromEntries([ ...new Set(evaluated.cases) ].sort().map(name => [ name, { request: requests[name], rules } ])),
            },
            templates: { [evaluated.template.repository]: evaluated.template.commit },
            lockfiles: { [evaluated.lockfile.template]: hashOf(evaluated.lockfile.path) },
            apiServer: { port: evaluated.port },
            agents: evaluated.agents,
        }, 'conditions.json');
    }

    /** `path`, relative to the home directory, as a path to a directory in it, or undefined when it isn't in it */
    private pathInHome(path: string): string | undefined {
        const inHome = relative(this.dependencies.home, path);
        return inHome === '' || inHome === '..' || inHome.startsWith(`..${ sep }`) || isAbsolute(inHome) ? undefined : inHome.split(sep).join('/');
    }

    /** Each @serenity-js package's npm integrity hash, as the saved lockfile installed it from its tarball */
    private tarballsOf(lockfile: string): Record<string, string> {
        const text = this.dependencies.filesystem.readFile(lockfile);
        if (text === undefined) {
            throw new Error(`${ lockfile } isn't there: the project's preparation saves it`);
        }
        let packages: Record<string, { resolved?: unknown, integrity?: unknown }>;
        try {
            packages = (JSON.parse(text) as { packages?: typeof packages } | null)?.packages ?? {};
        }
        catch (error) {
            throw new Error(`${ lockfile } isn't JSON: ${ (error as Error).message }`, { cause: error });
        }
        return Object.fromEntries(Object.entries(packages)
            .filter(([ path, entry ]) => path.startsWith('node_modules/@serenity-js/') && typeof entry.resolved === 'string' && entry.resolved.startsWith('file:') && typeof entry.integrity === 'string')
            .map(([ path, entry ]) => [ path.slice('node_modules/'.length), entry.integrity as string ]));
    }

    /** A SHA-256 of the skills the packages ship: each skills/ directory's path in the clone, and its hash, in order */
    private skillsHashOf(clone: string, skillDirectories: readonly string[]): string {
        const lines = skillDirectories.map(directory => `${ relative(clone, directory).split(sep).join('/') } ${ this.dependencies.hashOf(directory) }`).sort();
        return `sha256:${ createHash('sha256').update(`${ lines.join('\n') }\n`).digest('hex') }`;
    }
}

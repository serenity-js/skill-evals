import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../src/child-processes.ts';
import { nodeFilesystem } from '../src/filesystem.ts';
import { exclusionsOf, RunRepository } from '../src/run-repository.ts';

describe("a run's repository", () => {

    let root: string;
    let directory: string;
    let repositories: string;
    // the host's environment, with a credential the harness's git must not pass on to anything it runs
    const host = { ...process.env, GH_TOKEN: 'gho_secret' };
    const repository = () => new RunRepository({ run, filesystem: nodeFilesystem(), host, repositories });
    const write = (path: string, content: string) => {
        mkdirSync(join(directory, path, '..'), { recursive: true });
        writeFileSync(join(directory, path), content);
    };
    // the agent's own git, in the working copy, with none of the user's configuration either
    const agentGit = (...args: string[]) => execFileSync('git', [ '-c', 'user.name=agent', '-c', 'user.email=agent@localhost', '-c', 'commit.gpgsign=false', ...args ], {
        cwd: directory, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-run-repository-'));
        directory = join(root, 'run');
        repositories = join(root, 'repositories');
        mkdirSync(directory);
        write('package.json', '{}\n');
        write('src/greeting.ts', 'export const greeting = "Hello";\n');
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("starts at a commit of the working copy as it is, before the agent's run", () => {
        const start = repository().start(directory, []);

        expect(start.commit).toMatch(/^[\da-f]{40}$/);
        expect(repository().diffSince(directory, start)).toBe('');
        expect(start.exclusions).toEqual([]);
    });

    it('diffs what the agent added and changed since then', () => {
        const start = repository().start(directory, []);
        write('src/greeting.ts', 'export const greeting = "Hi";\n');
        write('src/visitor.ts', 'export const visitor = "Ada";\n');

        const diff = repository().diffSince(directory, start);

        expect(diff).toContain('-export const greeting = "Hello";\n+export const greeting = "Hi";');
        expect(diff).toContain('+++ b/src/visitor.ts');
    });

    it('diffs what the agent committed itself too, since it diffs against the commit the run started from, not HEAD', () => {
        const start = repository().start(directory, []);
        write('src/visitor.ts', 'export const visitor = "Ada";\n');
        agentGit('add', '--all');
        agentGit('commit', '--quiet', '--message', 'the agent commits its work');

        expect(repository().diffSince(directory, start)).toContain('+++ b/src/visitor.ts');
    });

    it('leaves out what it excludes, at the start and after the run, and diffs nothing else of it', () => {
        write('node_modules/x/index.js', 'module.exports = 1;\n');
        const start = repository().start(directory, exclusionsOf({ ignored: [ 'reports/' ], directories: { JOBS_DIR: 'jobs' } }));
        write('node_modules/x/index.js', 'module.exports = 2;\n');
        write('reports/index.html', '<html></html>\n');
        write('jobs/1.json', '{}\n');

        expect(repository().diffSince(directory, start)).toBe('');
    });

    it('leaves out a directory a project names only at the top of the working copy, however the project names it', () => {
        const start = repository().start(directory, exclusionsOf({ ignored: [ './reports' ], directories: { JOBS_DIR: 'data/../jobs' } }));
        write('src/jobs/keep.ts', 'export const keep = 1;\n');
        write('reports/index.html', '<html></html>\n');
        write('jobs/1.json', '{}\n');

        const diff = repository().diffSince(directory, start);

        expect(diff).toContain('+++ b/src/jobs/keep.ts');
        expect(diff).not.toContain('reports/index.html');
        expect(diff).not.toContain('jobs/1.json');
    });

    it("gives the agent a repository of its own in the working copy, at the run's start, as a user's project has, which isn't the harness's", () => {
        const start = repository().start(directory, exclusionsOf({}));
        write('node_modules/x/index.js', 'module.exports = 1;\n');

        expect(execFileSync('git', [ 'log', '--format=%s' ], { cwd: directory, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()).toBe('before the run');
        expect(execFileSync('git', [ 'status', '--porcelain' ], { cwd: directory, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null' } })).toBe('');
        expect(execFileSync('git', [ 'rev-parse', '--absolute-git-dir' ], { cwd: directory, encoding: 'utf8' }).trim()).toBe(join(realpathSync(directory), '.git'));
        expect(existsSync(join(repositories, 'run.git'))).toBe(true);
        expect(start.commit).toMatch(/^[\da-f]{40}$/);
    });

    it("runs nothing the agent's repository configures, and gives git none of the host's credentials", () => {
        const start = repository().start(directory, []);
        agentGit('init', '--quiet');
        const marker = join(root, 'ran');
        const leaves = `sh -c 'echo "$GH_TOKEN" >> ${ marker }; cat'`;
        agentGit('config', 'filter.planted.clean', leaves);
        agentGit('config', 'diff.external', leaves);
        agentGit('config', 'core.fsmonitor', leaves);
        write('.gitattributes', '*.ts filter=planted diff=planted\n');
        agentGit('config', 'diff.planted.textconv', leaves);
        write('src/greeting.ts', 'export const greeting = "Hi";\n');

        const diff = repository().diffSince(directory, start);

        expect(existsSync(marker)).toBe(false);
        expect(diff).toContain('+export const greeting = "Hi";');
    });

    it("diffs every change, whatever the agent's exclude file, index or attributes say", () => {
        write('src/hidden.ts', 'export const hidden = 1;\n');
        const start = repository().start(directory, []);
        agentGit('init', '--quiet');
        write('.git/info/exclude', 'src/\n');
        write('.gitattributes', '*.ts -diff\n');
        write('src/.gitignore', 'hidden.ts\nunseen.ts\n');
        write('src/greeting.ts', 'export const greeting = "Hi";\n');
        write('src/hidden.ts', 'export const hidden = 2;\n');
        write('src/unseen.ts', 'export const unseen = 3;\n');

        const diff = repository().diffSince(directory, start);

        expect(diff).toContain('+export const greeting = "Hi";');
        expect(diff).toContain('+export const hidden = 2;');
        expect(diff).toContain('+export const unseen = 3;');
        expect(diff).not.toContain('Binary files');
    });

    it("gives git the host's basics only, none of its credentials, and none of the user's configuration", () => {
        const environments: NodeJS.ProcessEnv[] = [];
        const recording: typeof run = (command, args, options) => {
            environments.push(options?.env ?? {});
            return run(command, args, options);
        };
        new RunRepository({ run: recording, filesystem: nodeFilesystem(), host, repositories }).start(directory, []);

        for (const env of environments) {
            expect(env).toMatchObject({ PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
            expect(Object.keys(env)).not.toContain('GH_TOKEN');
        }
        expect(environments.length).toBeGreaterThan(0);
    });

    it('commits as the harness, whoever runs it', () => {
        const start = repository().start(directory, []);

        expect(execFileSync('git', [ '--git-dir', join(repositories, 'run.git'), 'log', '--format=%an <%ae>', start.commit ], { encoding: 'utf8' }).trim()).toBe('skill-layouts <skill-layouts@localhost>');
    });
});

describe("what a run's diff leaves out", () => {

    it("is what the harness installed, the agents' own directories and the skills linked for them, and what the project's tests write, each at the top of the working copy", () => {
        const exclusions = exclusionsOf({ ignored: [ 'reports/' ], directories: { JOBS_DIR: 'jobs', RESULTS_DIR: 'job-results' } });

        expect([ ...exclusions ].sort()).toEqual([
            '.agents', '.claude', '.github/skills', '.kiro', 'job-results', 'jobs', 'node_modules', 'package-lock.json', 'reports', 'skills-lock.json',
        ]);
    });

    it("names each once, and takes a project's paths as paths, not as patterns", () => {
        const exclusions = exclusionsOf({ ignored: [ 'jobs/', 'node_modules', '!keep', '#x', 'a*b' ], directories: { JOBS_DIR: 'jobs' } });

        expect(exclusions.length).toBe(new Set(exclusions).size);
        expect(exclusions).toEqual(expect.arrayContaining([ '!keep', '#x', 'a*b' ]));
    });
});

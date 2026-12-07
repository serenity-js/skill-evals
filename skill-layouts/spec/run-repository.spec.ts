import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from '../src/child-processes.ts';
import { nodeFilesystem } from '../src/filesystem.ts';
import { exclusionsOf, RunRepository } from '../src/run-repository.ts';

describe("a run's repository", () => {

    let directory: string;
    const repository = new RunRepository({ run, filesystem: nodeFilesystem(), host: process.env });
    const write = (path: string, content: string) => {
        mkdirSync(join(directory, path, '..'), { recursive: true });
        writeFileSync(join(directory, path), content);
    };
    // the agent's own git, with nothing of the harness's settings
    const agentGit = (...args: string[]) => execFileSync('git', [ '-c', 'user.name=agent', '-c', 'user.email=agent@localhost', '-c', 'commit.gpgsign=false', ...args ], { cwd: directory, stdio: 'ignore' });

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'skill-layouts-run-repository-'));
        write('package.json', '{}\n');
        write('src/greeting.ts', 'export const greeting = "Hello";\n');
    });
    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    it("starts at a commit of the working copy as it is, before the agent's run", () => {
        const start = repository.start(directory, []);

        expect(start).toMatch(/^[\da-f]{40}$/);
        expect(repository.diffSince(directory, start)).toBe('');
    });

    it('diffs what the agent added and changed since then', () => {
        const start = repository.start(directory, []);
        write('src/greeting.ts', 'export const greeting = "Hi";\n');
        write('src/visitor.ts', 'export const visitor = "Ada";\n');

        const diff = repository.diffSince(directory, start);

        expect(diff).toContain('-export const greeting = "Hello";\n+export const greeting = "Hi";');
        expect(diff).toContain('+++ b/src/visitor.ts');
    });

    it('diffs what the agent committed itself too, since it diffs against the commit the run started from, not HEAD', () => {
        const start = repository.start(directory, []);
        write('src/visitor.ts', 'export const visitor = "Ada";\n');
        agentGit('add', '--all');
        agentGit('commit', '--quiet', '--message', 'the agent commits its work');

        expect(repository.diffSince(directory, start)).toContain('+++ b/src/visitor.ts');
    });

    it('leaves out what it excludes, at the start and after the run, and diffs nothing else of it', () => {
        write('node_modules/x/index.js', 'module.exports = 1;\n');
        const start = repository.start(directory, [ 'node_modules/', 'reports/', 'jobs/' ]);
        write('node_modules/x/index.js', 'module.exports = 2;\n');
        write('reports/index.html', '<html></html>\n');
        write('jobs/1.json', '{}\n');

        expect(repository.diffSince(directory, start)).toBe('');
    });

    it('commits as the harness, whoever runs it', () => {
        const start = repository.start(directory, []);

        expect(execFileSync('git', [ 'log', '--format=%an <%ae>', start ], { cwd: directory, encoding: 'utf8' }).trim()).toBe('skill-layouts <skill-layouts@localhost>');
    });
});

describe("what a run's diff leaves out", () => {

    it("is what the harness installed, the agents' own directories and the skills linked for them, and what the project's tests write", () => {
        const exclusions = exclusionsOf({ ignored: [ 'reports/' ], directories: { JOBS_DIR: 'jobs', RESULTS_DIR: 'job-results' } });

        expect(exclusions).toEqual(expect.arrayContaining([
            'node_modules/', 'package-lock.json', 'skills-lock.json', '.kiro/', '.agents/', '.claude/', '.github/skills/', 'reports/', 'jobs/', 'job-results/',
        ]));
    });

    it('names each once', () => {
        const exclusions = exclusionsOf({ ignored: [ 'jobs/', 'node_modules/' ], directories: { JOBS_DIR: 'jobs' } });

        expect(exclusions.length).toBe(new Set(exclusions).size);
    });
});

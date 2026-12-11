import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { addedLinesOf, AGENT_SKILL_DIRECTORIES, copiesOf, installDependencies, lockfileWithout, problemsWithLinkedSkills, shippedSkillDirectories, SKILLS_SYNC, withoutSkills, withTarballs } from '../src/project.ts';

describe('withTarballs', () => {

    const manifest = {
        name: 'template',
        dependencies: { '@serenity-js/core': '^3.49.0', '@serenity-js/mocha': '^3.49.0', 'mocha': '^12.0.3' },
        devDependencies: { 'typescript': '^5.9.3' },
    };
    const tarballs = { '@serenity-js/core': '/out/tarballs/1a2b3c4d/serenity-js-core-3.49.0.tgz', '@serenity-js/mocha': '/out/tarballs/1a2b3c4d/serenity-js-mocha-3.49.0.tgz' };

    it("points the template's Serenity/JS dependencies at the tarballs", () => {
        expect(withTarballs(manifest, tarballs).dependencies).toEqual({
            '@serenity-js/core': 'file:/out/tarballs/1a2b3c4d/serenity-js-core-3.49.0.tgz',
            '@serenity-js/mocha': 'file:/out/tarballs/1a2b3c4d/serenity-js-mocha-3.49.0.tgz',
            'mocha': '^12.0.3',
        });
    });

    it("overrides the packages' dependencies on each other too, which npm pack leaves as workspace:*", () => {
        expect(withTarballs(manifest, tarballs).overrides).toEqual({
            '@serenity-js/core': 'file:/out/tarballs/1a2b3c4d/serenity-js-core-3.49.0.tgz',
            '@serenity-js/mocha': 'file:/out/tarballs/1a2b3c4d/serenity-js-mocha-3.49.0.tgz',
        });
    });

    it("refuses a template that doesn't depend on a package the harness packed", () => {
        expect(() => withTarballs(manifest, { ...tarballs, '@serenity-js/rest': '/out/rest.tgz' })).toThrow(/doesn't depend on @serenity-js\/rest/);
    });
});

describe('AGENT_SKILL_DIRECTORIES', () => {
    it("are where npx skills links the project's skills for Kiro and Copilot, which both read them there", () => {
        expect(AGENT_SKILL_DIRECTORIES).toEqual([ '.kiro/skills', '.agents/skills' ]);
        expect(SKILLS_SYNC).toEqual([ 'experimental_sync', '-y', '-a', 'kiro-cli', 'github-copilot' ]);
    });
});

describe('the checks of a prepared project', () => {

    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    function packageAt(path: string, name: string) {
        mkdirSync(join(root, path), { recursive: true });
        writeFileSync(join(root, path, 'package.json'), JSON.stringify({ name, version: '3.49.0' }));
    }

    describe('copiesOf', () => {
        it('finds every copy of a package in node_modules, however deeply nested', () => {
            packageAt('node_modules/@serenity-js/core', '@serenity-js/core');
            packageAt('node_modules/@serenity-js/web/node_modules/@serenity-js/core', '@serenity-js/core');
            packageAt('node_modules/@serenity-js/web', '@serenity-js/web');

            expect(copiesOf(join(root, 'node_modules'), '@serenity-js/core')).toEqual([
                'node_modules/@serenity-js/core',
                'node_modules/@serenity-js/web/node_modules/@serenity-js/core',
            ]);
        });
    });

    describe('problemsWithLinkedSkills', () => {

        function skill(path: string, content = '# Skill\n') {
            mkdirSync(join(root, path), { recursive: true });
            writeFileSync(join(root, path, 'SKILL.md'), content);
        }

        function link(directory: string, name: string, target: string) {
            mkdirSync(join(root, directory), { recursive: true });
            symlinkSync(target, join(root, directory, name));
        }

        beforeEach(() => {
            skill('packed/core/serenity-js-screenplay');
            skill('project/node_modules/@serenity-js/core/skills/serenity-js-screenplay');
        });

        const problems = () => problemsWithLinkedSkills(join(root, 'project'), [ join(root, 'packed/core') ]);

        it("accepts a project whose agents' skill directories link the packages' skills", () => {
            link('project/.kiro/skills', 'serenity-js-screenplay', '../../node_modules/@serenity-js/core/skills/serenity-js-screenplay');
            link('project/.agents/skills', 'serenity-js-screenplay', '../../node_modules/@serenity-js/core/skills/serenity-js-screenplay');

            expect(problems()).toEqual([]);
        });

        it("reports a skill that is missing, or that the packages don't ship", () => {
            link('project/.kiro/skills', 'serenity-js-writing-tasks', '../../node_modules/@serenity-js/core/skills/serenity-js-screenplay');

            expect(problems()).toEqual([
                '.kiro/skills: links serenity-js-writing-tasks, but the packages ship serenity-js-screenplay',
                '.agents/skills: links nothing, but the packages ship serenity-js-screenplay',
            ]);
        });

        it("reports a linked skill whose files differ from the package's", () => {
            skill('project/node_modules/@serenity-js/core/skills/serenity-js-screenplay', '# Another skill\n');
            link('project/.kiro/skills', 'serenity-js-screenplay', '../../node_modules/@serenity-js/core/skills/serenity-js-screenplay');
            link('project/.agents/skills', 'serenity-js-screenplay', '../../node_modules/@serenity-js/core/skills/serenity-js-screenplay');

            expect(problems()).toEqual([
                ".kiro/skills/serenity-js-screenplay: SKILL.md differs from the package's",
                ".agents/skills/serenity-js-screenplay: SKILL.md differs from the package's",
            ]);
        });

        it('accepts no skills at all for a project without skills', () => {
            expect(problemsWithLinkedSkills(join(root, 'project'), [])).toEqual([]);
        });

        it('reports a skill linked in a project whose packages were installed without their skills', () => {
            link('project/.kiro/skills', 'serenity-js-screenplay', '../../node_modules/@serenity-js/core/skills/serenity-js-screenplay');

            expect(problemsWithLinkedSkills(join(root, 'project'), [])).toEqual([
                '.kiro/skills: links serenity-js-screenplay, but the packages were installed without their skills',
            ]);
        });
    });
});

describe('addedLinesOf', () => {
    it('reads the lines each file gained from a diff without context', () => {
        const diff = [
            'diff --git a/spec/a.spec.ts b/spec/a.spec.ts',
            '--- a/spec/a.spec.ts',
            '+++ b/spec/a.spec.ts',
            '@@ -3,0 +4,2 @@ describe',
            '+one',
            '+two',
            '@@ -10 +12 @@',
            '-old',
            '+new',
            'diff --git a/spec/b.spec.ts b/spec/b.spec.ts',
            'new file mode 100644',
            '--- /dev/null',
            '+++ b/spec/b.spec.ts',
            '@@ -0,0 +1,3 @@',
            '+a',
            '+b',
            '+c',
            'diff --git a/spec/c.spec.ts b/spec/c.spec.ts',
            'deleted file mode 100644',
            '--- a/spec/c.spec.ts',
            '+++ /dev/null',
            '@@ -1,2 +0,0 @@',
            '-gone',
            '-gone',
        ].join('\n');

        expect(addedLinesOf(diff)).toEqual(new Map([
            [ 'spec/a.spec.ts', new Set([ 4, 5, 12 ]) ],
            [ 'spec/b.spec.ts', new Set([ 1, 2, 3 ]) ],
        ]));
    });

    it('reads them from a diff with context, as a run saves it in diff.patch', () => {
        const diff = [
            'diff --git a/spec/a.spec.ts b/spec/a.spec.ts',
            '--- a/spec/a.spec.ts',
            '+++ b/spec/a.spec.ts',
            '@@ -3,4 +3,5 @@ describe',
            ' context',
            '-old',
            '+new',
            '+another',
            ' context',
            ' context',
            '\\ No newline at end of file',
        ].join('\n');

        expect(addedLinesOf(diff)).toEqual(new Map([ [ 'spec/a.spec.ts', new Set([ 4, 5 ]) ] ]));
    });

    it("takes an added line that reads as a file's header, as one whose text is '++ b/<path>' does, for the line it is, by the hunk's count of its lines", () => {
        const diff = [
            'diff --git a/src/a.ts b/src/a.ts',
            '--- a/src/a.ts',
            '+++ b/src/a.ts',
            '@@ -1,2 +1,5 @@',
            ' context',
            '+++ b/src/other.ts',
            '+@@ -0,0 +1,9 @@',
            '+--- a/src',
            ' context',
            'diff --git a/src/b.ts b/src/b.ts',
            '--- a/src/b.ts',
            '+++ b/src/b.ts',
            '@@ -0,0 +1 @@',
            '++++ b/src/c.ts',
        ].join('\n');

        expect(addedLinesOf(diff)).toEqual(new Map([ [ 'src/a.ts', new Set([ 2, 3, 4 ]) ], [ 'src/b.ts', new Set([ 1 ]) ] ]));
    });

    it("reads the paths git quotes, such as one with a non-ASCII character or a quote, and those with a space, as they're named", () => {
        const diff = [
            '+++ "b/src/caf\\303\\251.ts"',
            '@@ -0,0 +1 @@',
            '+one',
            '+++ "b/src/a \\"quoted\\" name.ts"\t',
            '@@ -0,0 +1 @@',
            '+two',
            '+++ b/src/a 🙂 name.ts\t',
            '@@ -0,0 +1 @@',
            '+three',
        ].join('\n');

        expect(addedLinesOf(diff)).toEqual(new Map([ [ 'src/café.ts', new Set([ 1 ]) ], [ 'src/a "quoted" name.ts', new Set([ 1 ]) ], [ 'src/a 🙂 name.ts', new Set([ 1 ]) ] ]));
    });
});

describe('installDependencies', () => {

    let root: string;
    let project: string;
    let saved: string;
    let commands: string[];

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-install-'));
        project = join(root, 'project');
        saved = join(root, 'results', 'layouts', 'b', 'package-lock.json');
        mkdirSync(project);
        writeFileSync(join(project, 'package-lock.json'), "{ \"the template's\": true }");
        commands = [];
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    // npm, standing in: install writes a lockfile, ci needs one
    const npm = (command: string, args: string[], cwd: string) => {
        commands.push(`${ command } ${ args[0] }`);
        if (args[0] === 'install') {
            writeFileSync(join(cwd, 'package-lock.json'), '{ "resolved": "the first time" }');
        }
        if (args[0] === 'ci' && ! existsSync(join(cwd, 'package-lock.json'))) {
            throw new Error('npm ci needs a lockfile');
        }
        return '';
    };

    it("resolves the dependencies the first time a layout is prepared for an --out, and saves npm's lockfile in the results", () => {
        installDependencies(project, saved, npm);

        expect(commands).toEqual([ 'npm install' ]);
        expect(readFileSync(saved, 'utf8')).toBe('{ "resolved": "the first time" }');
    });

    it('installs from the saved lockfile with npm ci after that, so a resume gets the same third-party versions', () => {
        installDependencies(project, saved, npm);
        rmSync(project, { recursive: true });
        mkdirSync(project);
        commands = [];

        installDependencies(project, saved, npm);

        expect(commands).toEqual([ 'npm ci' ]);
        expect(readFileSync(join(project, 'package-lock.json'), 'utf8')).toBe('{ "resolved": "the first time" }');
    });
});

describe('the lockfile of the project without skills', () => {

    let root: string;
    const packed = (name: string) => join(root, 'work', 'tarballs', 'packed', name);
    const repacked = (name: string) => join(root, 'work', 'tarballs', 'without-skills', name);

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-lockfile-'));
        mkdirSync(join(root, 'work', 'tarballs', 'without-skills'), { recursive: true });
        // core repacked without its skills, rest copied as it was packed
        writeFileSync(repacked('serenity-js-core-3.0.0.tgz'), 'core, without its skills');
        writeFileSync(repacked('serenity-js-rest-3.0.0.tgz'), 'rest, as it was packed');
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    /** A lockfile as npm saves one for the project with skills: the packed tarballs, by their paths from it, and a dependency from the registry */
    const withSkills = {
        name: 'greeter',
        lockfileVersion: 3,
        packages: {
            // the project's own dependencies as its manifest names them, by their absolute paths, and the tarballs npm
            // installed by their paths from the project
            '': { name: 'greeter', dependencies: { '@serenity-js/core': 'file:/work/tarballs/packed/serenity-js-core-3.0.0.tgz', '@serenity-js/rest': 'file:/work/tarballs/packed/serenity-js-rest-3.0.0.tgz', 'mocha': '^11.0.0' } },
            'node_modules/@serenity-js/core': { version: '3.0.0', resolved: 'file:../../../tarballs/packed/serenity-js-core-3.0.0.tgz', integrity: 'sha512-core-with-skills', license: 'Apache-2.0' },
            'node_modules/@serenity-js/rest': { version: '3.0.0', resolved: 'file:../../../tarballs/packed/serenity-js-rest-3.0.0.tgz', integrity: 'sha512-rest', license: 'Apache-2.0' },
            // a copy of core that npm nested, installed from the same tarball
            'node_modules/@serenity-js/rest/node_modules/@serenity-js/core': { version: '3.0.0', resolved: 'file:../../../tarballs/packed/serenity-js-core-3.0.0.tgz', integrity: 'sha512-core-with-skills' },
            'node_modules/mocha': { version: '11.0.0', resolved: 'https://registry.npmjs.org/mocha/-/mocha-11.0.0.tgz', integrity: 'sha512-mocha' },
        },
    };
    const integrityOf = (path: string) => `sha512-${ createHash('sha512').update(readFileSync(path)).digest('base64') }`;

    it("is the project with skills', with each package from the tarball repacked without its skills, so both conditions install the same third-party versions", () => {
        const without = JSON.parse(lockfileWithout(JSON.stringify(withSkills), {
            '@serenity-js/core': [ packed('serenity-js-core-3.0.0.tgz'), repacked('serenity-js-core-3.0.0.tgz') ],
            '@serenity-js/rest': [ packed('serenity-js-rest-3.0.0.tgz'), repacked('serenity-js-rest-3.0.0.tgz') ],
        }));

        expect(without).toEqual({
            ...withSkills,
            packages: {
                '': { name: 'greeter', dependencies: { '@serenity-js/core': 'file:/work/tarballs/without-skills/serenity-js-core-3.0.0.tgz', '@serenity-js/rest': 'file:/work/tarballs/without-skills/serenity-js-rest-3.0.0.tgz', 'mocha': '^11.0.0' } },
                'node_modules/@serenity-js/core': { version: '3.0.0', resolved: 'file:../../../tarballs/without-skills/serenity-js-core-3.0.0.tgz', integrity: integrityOf(repacked('serenity-js-core-3.0.0.tgz')), license: 'Apache-2.0' },
                'node_modules/@serenity-js/rest': { version: '3.0.0', resolved: 'file:../../../tarballs/without-skills/serenity-js-rest-3.0.0.tgz', integrity: integrityOf(repacked('serenity-js-rest-3.0.0.tgz')), license: 'Apache-2.0' },
                'node_modules/@serenity-js/rest/node_modules/@serenity-js/core': { version: '3.0.0', resolved: 'file:../../../tarballs/without-skills/serenity-js-core-3.0.0.tgz', integrity: integrityOf(repacked('serenity-js-core-3.0.0.tgz')) },
                'node_modules/mocha': withSkills.packages['node_modules/mocha'],
            },
        });
    });

    it("names the lockfile of the project with skills when it isn't one", () => {
        expect(() => lockfileWithout('{ not json', {})).toThrow("the lockfile of the project with skills isn't JSON");
        expect(() => lockfileWithout('{}', {})).toThrow('the lockfile of the project with skills has no packages');
        expect(() => lockfileWithout('null', {})).toThrow('the lockfile of the project with skills has no packages');
    });

    it("refuses a lockfile that doesn't install a package from its packed tarball, which its project without skills would then install from somewhere else", () => {
        expect(() => lockfileWithout(JSON.stringify(withSkills), { '@serenity-js/mocha': [ packed('serenity-js-mocha-3.0.0.tgz'), repacked('serenity-js-mocha-3.0.0.tgz') ] }))
            .toThrow("the lockfile of the project with skills doesn't install @serenity-js/mocha from its tarball, serenity-js-mocha-3.0.0.tgz");
    });
});

describe('shippedSkillDirectories', () => {

    let clone: string;

    beforeEach(() => {
        clone = mkdtempSync(join(tmpdir(), 'skill-layouts-shipped-'));
    });
    afterEach(() => rmSync(clone, { recursive: true, force: true }));

    it('are the skills/ directories of the packages that ship skills, in the clone, those it has', () => {
        mkdirSync(join(clone, 'packages', 'core', 'skills', 'serenity-js-screenplay'), { recursive: true });
        mkdirSync(join(clone, 'packages', 'rest', 'skills'), { recursive: true });

        expect(shippedSkillDirectories(clone)).toEqual([ join(clone, 'packages', 'core', 'skills') ]);
    });

    it('are none for a clone without any', () => {
        expect(shippedSkillDirectories(clone)).toEqual([]);
    });
});

// each spec repacks the packages once or twice, after its beforeEach packs them, and took up to 2.4 s on CI's macOS
// runners, about three times as long as locally, and slower still while other spec files run alongside, so they get
// 20 s rather than 5
describe('withoutSkills', { timeout: 20_000 }, () => {

    let root: string;
    let packed: { tarballs: Record<string, string>, commit: string };
    const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
    const filesIn = (tarball: string) => execFileSync('tar', [ '-tzf', tarball ], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-layouts-tarballs-'));
        const pkg = join(root, 'mocha');
        mkdirSync(join(pkg, 'skills', 'serenity-js-writing-tests'), { recursive: true });
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@serenity-js/mocha', version: '3.49.0' }));
        writeFileSync(join(pkg, 'index.js'), 'module.exports = {}\n');
        writeFileSync(join(pkg, 'skills', 'serenity-js-writing-tests', 'SKILL.md'), '# Writing tests\n');
        const [ { filename } ] = JSON.parse(execFileSync('npm', [ 'pack', '--json', '--pack-destination', root ], { cwd: pkg, encoding: 'utf8' }));
        const assertions = join(root, 'assertions');
        // a skill of its own, which no layout replaced, so it stays
        mkdirSync(join(assertions, 'skills', 'serenity-js-assertions'), { recursive: true });
        writeFileSync(join(assertions, 'package.json'), JSON.stringify({ name: '@serenity-js/assertions', version: '3.49.0' }));
        writeFileSync(join(assertions, 'skills', 'serenity-js-assertions', 'SKILL.md'), '# Assertions\n');
        const [ { filename: assertionsTarball } ] = JSON.parse(execFileSync('npm', [ 'pack', '--json', '--pack-destination', root ], { cwd: assertions, encoding: 'utf8' }));
        packed = { tarballs: { '@serenity-js/mocha': join(root, filename), '@serenity-js/assertions': join(root, assertionsTarball) }, commit: 'abc' };
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("gives npm none of the harness's credentials, the agents' included, but what a command line needs to work", () => {
        // an npm first on PATH that records the environment it's given, then runs the real one
        const bin = join(root, 'bin');
        const recorded = join(root, 'npm.env');
        mkdirSync(bin);
        writeFileSync(join(bin, 'npm'), `#!/bin/sh\nenv > '${ recorded }'\nexec '${ execFileSync('which', [ 'npm' ], { encoding: 'utf8' }).trim() }' "$@"\n`, { mode: 0o755 });
        const credentials = { KIRO_API_KEY: 'kiro-key', COPILOT_GITHUB_TOKEN: 'github_pat_1', GH_TOKEN: 'gho_1', NPM_TOKEN: 'npm-token', AWS_SECRET_ACCESS_KEY: 'aws-secret' };
        const host = { ...process.env };
        Object.assign(process.env, credentials, { PATH: `${ bin }:${ process.env.PATH }` });
        try {
            withoutSkills(packed, join(root, 'work'));
        }
        finally {
            for (const name of Object.keys(credentials)) {
                delete process.env[name];
            }
            Object.assign(process.env, host);
        }

        const names = readFileSync(recorded, 'utf8').split('\n').map(line => line.split('=')[0]);
        expect(names).toEqual(expect.arrayContaining([ 'PATH', 'HOME' ]));
        for (const name of Object.keys(credentials)) {
            expect(names, name).not.toContain(name);
        }
    });

    it('gives npm the proxies and certificate authorities the host names', () => {
        const bin = join(root, 'bin');
        const recorded = join(root, 'npm.env');
        mkdirSync(bin);
        writeFileSync(join(bin, 'npm'), `#!/bin/sh\nenv > '${ recorded }'\nexec '${ execFileSync('which', [ 'npm' ], { encoding: 'utf8' }).trim() }' "$@"\n`, { mode: 0o755 });
        const network = {
            HTTP_PROXY: 'http://proxy.example:3128', HTTPS_PROXY: 'http://proxy.example:3128', http_proxy: 'http://proxy.example:3128', https_proxy: 'http://proxy.example:3128',
            NO_PROXY: 'registry.example', no_proxy: 'registry.example', NODE_EXTRA_CA_CERTS: join(root, 'ca.pem'), SSL_CERT_FILE: join(root, 'ca.pem'), SSL_CERT_DIR: root,
        };
        const host = { ...process.env };
        Object.assign(process.env, network, { PATH: `${ bin }:${ process.env.PATH }` });
        try {
            withoutSkills(packed, join(root, 'work'));
        }
        finally {
            for (const name of Object.keys(network)) {
                delete process.env[name];
            }
            Object.assign(process.env, host);
        }

        const recordedNetwork = Object.fromEntries(readFileSync(recorded, 'utf8').split('\n').filter(line => line.includes('=')).map(line => [ line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1) ]).filter(([ name ]) => name in network));
        expect(recordedNetwork).toEqual(network);
    });

    it('repacks the packages that ship skills without their skills/', () => {
        expect(filesIn(withoutSkills(packed, join(root, 'work'))['@serenity-js/mocha'])).toEqual([ 'package/index.js', 'package/package.json' ]);
    });

    it("copies the other packages as they are, whatever they hold, since only core's and mocha's skills were the layouts'", () => {
        const copied = withoutSkills(packed, join(root, 'work'))['@serenity-js/assertions'];

        expect(sha(copied)).toBe(sha(packed.tarballs['@serenity-js/assertions']));
        expect(filesIn(copied)).toContain('package/skills/serenity-js-assertions/SKILL.md');
    });

    it("repacks them byte for byte the same every time, so a saved lockfile's integrity hashes still match", () => {
        const tarball = withoutSkills(packed, join(root, 'work'))['@serenity-js/mocha'];
        const first = sha(tarball);
        // with no time in the gzip header, as npm pack writes it, unlike tar, so a repack a second later is the same too
        const gzipTime = [ ...readFileSync(tarball).subarray(4, 8) ];
        const second = sha(withoutSkills(packed, join(root, 'work'))['@serenity-js/mocha']);

        expect(second).toBe(first);
        expect(gzipTime).toEqual([ 0, 0, 0, 0 ]);
    });

    it('puts them in the work directory, apart from the packed ones', () => {
        expect(withoutSkills(packed, join(root, 'work'))['@serenity-js/mocha']).toBe(join(root, 'work', 'tarballs', 'without-skills', 'serenity-js-mocha-3.49.0.tgz'));
    });
});


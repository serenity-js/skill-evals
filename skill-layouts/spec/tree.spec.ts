import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hashOf } from '../src/tree.ts';

describe('hashOf', () => {

    let copy: string;

    beforeEach(() => {
        copy = mkdtempSync(join(tmpdir(), 'skill-layouts-hash-'));
        // a project's files
        mkdirSync(join(copy, 'spec', 'screenplay'), { recursive: true });
        writeFileSync(join(copy, 'package.json'), '{}\n');
        writeFileSync(join(copy, 'spec', 'screenplay', 'tasks.ts'), 'export const Add = 1;\n');
    });
    afterEach(() => rmSync(copy, { recursive: true, force: true }));

    it('changes when any file of a directory changes, however deep', () => {
        const before = hashOf(copy);
        writeFileSync(join(copy, 'spec', 'screenplay', 'tasks.ts'), 'changed\n');

        expect(hashOf(copy)).not.toBe(before);
    });

    it("changes when a file is renamed, though its contents don't", () => {
        const before = hashOf(copy);
        cpSync(join(copy, 'spec', 'screenplay', 'tasks.ts'), join(copy, 'spec', 'screenplay', 'renamed.ts'));
        rmSync(join(copy, 'spec', 'screenplay', 'tasks.ts'));

        expect(hashOf(copy)).not.toBe(before);
    });

    it("is the same for the same files, and says it's a SHA-256", () => {
        expect(hashOf(copy)).toBe(hashOf(copy));
        expect(hashOf(copy)).toMatch(/^sha256:[\da-f]{64}$/);
    });

    it('throws at a .git, at any depth, rather than read it as files', () => {
        mkdirSync(join(copy, 'spec', '.git'));

        expect(() => hashOf(copy)).toThrow(`${ join(copy, 'spec', '.git') } is a .git`);
    });

    it('hashes a single file too', () => {
        expect(hashOf(join(copy, 'package.json'))).toMatch(/^sha256:/);
    });
});

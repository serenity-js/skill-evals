import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { checkReferences, parseArguments } from '../src/cli.ts';
import { evalRoot } from '../src/layouts.ts';
import { madeWrong, markersIn, referenceFilesOf } from '../src/references.ts';
import { loadRequests } from '../src/requests.ts';

describe('the reference solutions', () => {

    const { requests, heldBack } = loadRequests();
    const all = [ ...requests, ...heldBack ];

    it('cover every request, held back or not, in fixtures/reference-solutions/<request id>/', () => {
        expect(all.filter(({ id }) => ! existsSync(join(evalRoot, 'fixtures', 'reference-solutions', id))).map(({ id }) => id)).toEqual([]);
    });

    it("mark the expected value of each, but the control's, once, with what makes it wrong", () => {
        const marked = Object.fromEntries(all.map(({ id }) => [ id, markersIn(referenceFilesOf(id)).length ]));

        expect(marked).toEqual(Object.fromEntries(all.map(({ id, needs }) => [ id, needs.length === 0 ? 0 : 1 ])));
    });

    it('can each be made wrong by its marker', () => {
        for (const { id } of all.filter(({ needs }) => needs.length > 0)) {
            expect(() => madeWrong(referenceFilesOf(id)), id).not.toThrow();
        }
    });
});

describe('making a reference wrong', () => {

    const files = (spec: string) => new Map([ [ 'spec/x.spec.ts', spec ] ]);

    it('replaces what the marker names on its own line, and leaves the rest of the file as it was', () => {
        const wrong = madeWrong(files([
            "Ensure.that(Result(), equals('7')),    // wrong: '7' => '8'",
            "Ensure.that(Other(), equals('7')),",
        ].join('\n')));

        expect(wrong.get('spec/x.spec.ts')).toBe([
            "Ensure.that(Result(), equals('8')),    // wrong: '7' => '8'",
            "Ensure.that(Other(), equals('7')),",
        ].join('\n'));
    });

    it("refuses a marker whose value isn't on its line, so a stale marker can't make a check pass", () => {
        expect(() => madeWrong(files("Ensure.that(Result(), equals('7')),    // wrong: '6' => '8'")))
            .toThrow("spec/x.spec.ts:1: the marker makes '6' wrong, but the code on its line doesn't have '6'");
    });

    it('refuses a reference with more than one marker, or none', () => {
        expect(() => madeWrong(files('equals(1)    // wrong: 1 => 2\nequals(3)    // wrong: 3 => 4')))
            .toThrow('the reference solution has 2 markers of its expected value; it needs exactly one');
        expect(() => madeWrong(files('equals(1)')))
            .toThrow('the reference solution has 0 markers of its expected value; it needs exactly one');
    });

    // $& stands for the value made wrong, $$ for one $, and $` for what came before it, when a replacement is a
    // string rather than a callback, so each would make the reference something other than what the marker says
    it.each([
        [ "'$&8'", "Ensure.that(Result(), equals('$&8')),    // wrong: '7' => '$&8'" ],
        [ "'$$8'", "Ensure.that(Result(), equals('$$8')),    // wrong: '7' => '$$8'" ],
        [ "'x$`y'", "Ensure.that(Result(), equals('x$`y')),    // wrong: '7' => 'x$`y'" ],
    ])('puts a value with %s in it in as it is, rather than letting its $ tokens stand for the code around it', (to, expected) => {
        const wrong = madeWrong(files(`Ensure.that(Result(), equals('7')),    // wrong: '7' => ${ to }`));

        expect(wrong.get('spec/x.spec.ts')).toBe(expected);
    });
});

describe('--check-references', () => {

    it('takes --specs, the specs directory whose cases\' references it checks, and nothing else checks the requests\' any more', () => {
        expect(() => parseArguments([ '--check-references', '--serenity-js', '/clone', '--out', '/out' ], '/'))
            .toThrow("--check-references and --specs <dir> go together: the specs directory whose cases' references to check");
    });

    it("doesn't combine with a mode or another action, since it runs no agent", () => {
        for (const other of [ '--pilot', '--smoke', '--prepare-only', '--summarise' ]) {
            expect(() => parseArguments([ '--check-references', '--specs', '/specs', other, '--serenity-js', '/clone', '--out', '/out' ], '/'), other).toThrow(/usage/);
        }
        expect(() => parseArguments([ '--check-references', '--specs', '/specs', '--held-back', 'b', '--serenity-js', '/clone', '--out', '/out' ], '/')).toThrow(/usage/);
    });

    it('refuses to check anything without the specs directory, when it\'s called without one', async () => {
        const args = { ...parseArguments([ '--check-references', '--specs', '/no-such-specs', '--serenity-js', '/no-such-clone', '--out', '/no-such-out' ], '/'), specs: undefined };

        await expect(checkReferences(args, { sandboxProblems: () => [] }))
            .rejects.toThrow("--check-references and --specs <dir> go together: the specs directory whose cases' references to check");
    });

    it("refuses to check anything where sandbox-exec can't start, before it reads the specs, packs or prepares anything", async () => {
        const args = parseArguments([ '--check-references', '--specs', '/no-such-specs', '--serenity-js', '/no-such-clone', '--out', '/no-such-out' ], '/');

        await expect(checkReferences(args, { sandboxProblems: () => [ "sandbox-exec can't start here" ] }))
            .rejects.toThrow("nothing checked: sandbox-exec can't start here");
    });
});

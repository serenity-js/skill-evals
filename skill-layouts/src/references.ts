// The reference solutions of the requests, and their markers: the expected value each one makes wrong, which
// --check-references --specs checks the cases' references with, in case-references.ts.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { evalRoot } from './layouts.ts';
import { filesUnder } from './tree.ts';

export const REFERENCE_SOLUTIONS = join(evalRoot, 'fixtures', 'reference-solutions');

/**
 * Marks the expected value of a reference solution, at the end of its line, e.g.
 * `Ensure.that(ResultFile(jobFile), equals('7')),    // wrong: '7' => '8'`, which makes `'7'` `'8'` on that line.
 */
const MARKER = /\s*\/\/ wrong: (.+) => (.+?)\s*$/;

export interface Marker {
    file: string;
    /** 1-based */
    line: number;
    from: string;
    to: string;
}

/** The files of a request's reference solution, by their paths relative to it, e.g. `spec/math-js_api.spec.ts`. */
export function referenceFilesOf(id: string, solutions: string = REFERENCE_SOLUTIONS): Map<string, string> {
    const directory = join(solutions, id);
    if (! existsSync(directory)) {
        throw new Error(`there's no reference solution of ${ id } in ${ solutions }`);
    }
    return new Map(filesUnder(directory).map(path => [ path, readFileSync(join(directory, path), 'utf8') ]));
}

export function markersIn(files: Map<string, string>): Marker[] {
    return [ ...files ].flatMap(([ file, content ]) => content.split('\n').flatMap((text, index) => {
        const marker = MARKER.exec(text);
        return marker ? [ { file, line: index + 1, from: marker[1], to: marker[2] } ] : [];
    }));
}

/** The reference's files without the marker of their expected value, as an exemplar shows them: the code alone. */
export function withoutMarkers(files: Map<string, string>): Map<string, string> {
    return new Map([ ...files ].map(([ file, content ]) => [ file, content.split('\n').map(line => line.replace(MARKER, '')).join('\n') ]));
}

/** The reference's files with its expected value made wrong, as its one marker says, and nothing else changed. */
export function madeWrong(files: Map<string, string>): Map<string, string> {
    const markers = markersIn(files);
    if (markers.length !== 1) {
        throw new Error(`the reference solution has ${ markers.length } markers of its expected value; it needs exactly one`);
    }
    const [ { file, line, from, to } ] = markers;
    const lines = files.get(file)!.split('\n');
    const text = lines[line - 1];
    const code = text.slice(0, MARKER.exec(text)!.index);
    if (! code.includes(from)) {
        throw new Error(`${ file }:${ line }: the marker makes ${ from } wrong, but the code on its line doesn't have ${ from }`);
    }
    // the value goes in through a callback, so that $& and the other replacement tokens stand for themselves rather
    // than for the value made wrong or the code around it; replace, not replaceAll, so only the first value changes
    lines[line - 1] = `${ code.replace(from, () => to) }${ text.slice(code.length) }`;
    return new Map([ ...files, [ file, lines.join('\n') ] ]);
}

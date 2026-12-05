// Converts the rounds the layouts evaluation recorded into the results format, once, for the archive:
//
//   node scripts/convert-rounds.ts --specs <dir> --out <dir> <round> [<round>...]
//
// Each <round> is a round's directory, with its results in pilot/; it's converted into <out>/<round's name>/, a
// results directory for each layout, with manifest.json, which lists every original file and what became of it. The
// specs are those the requests became: the conversion refuses them unless each request is its case.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { run } from '../skill-layouts/src/child-processes.ts';
import { hashOf } from '../skill-layouts/src/conditions.ts';
import { CHECKLIST } from '../skill-layouts/src/conventions.ts';
import { GIT_SETTINGS, gitEnvironment } from '../skill-layouts/src/git.ts';
import { harnessSkillDirectories, LAYOUTS_SKILLS } from '../skill-layouts/src/harness-skills.ts';
import { ReviewGuide } from '../skill-layouts/src/judging/review-guide.ts';
import { evalRoot } from '../skill-layouts/src/layouts.ts';
import { loadRequests } from '../skill-layouts/src/requests.ts';
import { casesAreRequests, convertRound } from '../skill-layouts/src/results/conversion.ts';
import { REVIEW_GUIDE } from '../skill-layouts/src/review.ts';
import { gitDirectoryDiff } from '../skill-layouts/src/rules.ts';
import { Specs } from '../skill-layouts/src/specs.ts';

const { values, positionals } = parseArgs({ options: { specs: { type: 'string' }, out: { type: 'string' } }, allowPositionals: true });
if (! values.specs || ! values.out || positionals.length === 0) {
    throw new Error('usage: node scripts/convert-rounds.ts --specs <dir> --out <dir> <round> [<round>...]');
}
const specsDirectory = resolve(values.specs);
const out = resolve(values.out);

const specs = Specs.read(specsDirectory, gitDirectoryDiff(run));
const problems = [ ...specs.validate(), ...(() => {
    const { requests, heldBack } = loadRequests();
    return casesAreRequests(specs, [ ...requests, ...heldBack ], { root: evalRoot, hashOf });
})() ];
if (problems.length > 0) {
    throw new Error(`the specs aren't the requests the rounds were run with:\n${ problems.map(problem => `  ${ problem }`).join('\n') }`);
}
const repositories = [ ...new Set([ ...specs.projects.values() ].map(project => project.definition.template.repository)) ];
if (repositories.length !== 1) {
    throw new Error(`the specs' projects start from ${ repositories.length } templates, and the rounds were run from one`);
}

// the specs' commit, when they're a clone with nothing uncommitted, so conditions.json names exactly what they were;
// git runs in their clone with the harness's settings, so the clone's configuration names no command for it to run
const git = (...args: string[]) => run('git', [ ...GIT_SETTINGS, ...args ], { cwd: specsDirectory, env: gitEnvironment(process.env) }).trim();
const inRepository = existsSync(join(specsDirectory, '.git'));
if (inRepository && git('status', '--porcelain') !== '') {
    throw new Error(`${ specsDirectory } has uncommitted changes: commit them, so the converted conditions name the specs' commit`);
}

const context = {
    specsCommit: inRepository ? git('rev-parse', 'HEAD') : null,
    requestHashes: specs.requestHashes(hashOf),
    templateRepository: repositories[0],
    rulesHash: hashOf(join(evalRoot, 'src', 'conventions.ts')),
    hidden: LAYOUTS_SKILLS,
    guide: ReviewGuide.parse(readFileSync(REVIEW_GUIDE, 'utf8'), CHECKLIST),
    skills: harnessSkillDirectories(),
    hashOf,
    home: homedir(),
    // Copilot's encrypted ID of each model call, which gitleaks' generic-api-key rule takes for a key: not one the scans
    // know, but nothing reads it, so the archive has none. Copilot writes it as apiCallId, and again as the next call's
    // previousResponseId and in a usage checkpoint's model_call_id
    redactions: [ { rule: 'generic-api-key', files: [ 'stream.jsonl' ], pattern: /("(?:apiCallId|previousResponseId|model_call_id)":")(?:[^"\\]|\\.)*(")/g } ],
};

for (const round of positionals.map(path => resolve(path))) {
    const converted = join(out, basename(round));
    if (`${ converted }/`.startsWith(`${ round }/`)) {
        throw new Error(`${ converted } is inside ${ round }: give the conversion an --out outside the rounds, so it writes nothing into the originals`);
    }
    if (existsSync(converted)) {
        throw new Error(`${ converted } exists: give the conversion an --out without the round in it`);
    }
    const { layouts, manifest } = (() => {
        try {
            return convertRound(round, converted, context);
        }
        catch (error) {
            // a refused round leaves nothing half converted, so it can be converted again once it's fixed
            rmSync(converted, { recursive: true, force: true });
            throw error;
        }
    })();
    const counts = (as: string) => manifest.filter(entry => entry.as === as).length;
    console.log(`${ basename(round) }: ${ Object.entries(layouts).map(([ layout, runs ]) => `${ layout } ${ runs }`).join(', ') } runs; of its ${ manifest.length } files, ${ counts('converted') } converted, ${ counts('copied') } copied, ${ counts('redacted') } copied with redactions, ${ counts('originals only') } in the originals only: ${ converted }`);
}

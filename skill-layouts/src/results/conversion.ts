// Converts a round the layouts evaluation recorded, `<round>/pilot/`, into the results format: a directory of results
// directories, one per layout, `<out>/<layout>/`, and a manifest of every original file and what became of it. It
// reads the originals with the readers that wrote them, results.ts and records.ts, and runs once, before it's deleted
// with them, so it uses Node.js's filesystem directly, as those readers do, rather than one it's given. Each converted
// file is read back through its schema once it's written.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { adapterOf } from '../agents/index.ts';
import { CHECKLIST, exercises } from '../conventions.ts';
import { nodeFilesystem, writeJsonTo } from '../judging/filesystem.ts';
import type { ReviewGuide } from '../judging/review-guide.ts';
import { LAYOUTS } from '../layouts.ts';
import type { Request } from '../requests.ts';
import { Results } from '../results.ts';
import { asVerdict, type PlannedRun as OriginalRun } from '../review.ts';
import type { RunRecord as OriginalRecord } from '../runs.ts';
import { parseJson, validated } from '../schemas/problems.ts';
import { escaped, type SkillDirectories } from '../skill-directories.ts';
import type { Specs } from '../specs.ts';
import { ResultsDirectory } from './results-directory.ts';
import { Conditions, type PlannedRun, Reviews, RunRecord } from './schemas.ts';
import { Summary } from './summary.ts';

/** What the conversion needs besides the round: what the converted conditions record, and what checks the runs' reads */
export interface ConversionContext {
    /** The specs' commit, or null when they aren't in a repository */
    specsCommit: string | null;
    /** Each case's request hash, from the specs directory the requests became */
    requestHashes: Readonly<Record<string, string>>;
    /** The template's repository, as the specs' projects name it */
    templateRepository: string;
    /** The hash of conventions.ts, which scored the rules of the runs */
    rulesHash: string;
    /** The skill names the judge's inputs hide */
    hidden: readonly string[];
    /** Which of the reviewer's verdicts the review's guide cites, and so aren't held out */
    guide: Pick<ReviewGuide, 'cites'>;
    /** What a run's stream is parsed for its skill reads with */
    skills: SkillDirectories;
    hashOf: (path: string) => string;
    /** The home directory the serenity-js checkout's path is recorded from */
    home: string;
    /**
     * What's redacted in the files of a run the conversion copies, by their names, such as `stream.jsonl`: each match
     * of a global pattern has its value, between the pattern's two groups, replaced with `[redacted: <rule>]`
     */
    redactions: ReadonlyArray<{ rule: string, files: readonly string[], pattern: RegExp }>;
    /** The name of the user who made the runs, which the archive mustn't have */
    user: string;
}

/** What an original file became */
export interface ManifestEntry {
    /** Its path in the original round's directory */
    path: string;
    sha256: string;
    as: 'converted' | 'copied' | 'redacted' | 'originals only';
    /** The converted files it went into, in the converted round's directory */
    to: string[];
    /** For a redacted copy, how many values each rule redacted, and the copy's SHA-256 */
    redacted?: Record<string, number>;
    redactedSha256?: string;
}

export interface ConvertedRound {
    name: string;
    /** The runs of each layout */
    layouts: Record<string, number>;
    manifest: ManifestEntry[];
}

/**
 * Copilot's encrypted ID of each model call, which gitleaks' generic-api-key rule takes for a key: not a credential
 * the scans know, but nothing reads it, so the archive has none. Copilot writes each as apiCallId, and again as the
 * next call's previousResponseId and in a usage checkpoint's model_call_id, in its stream's JSON lines
 */
export const COPILOT_CALL_IDS = {
    rule: 'generic-api-key',
    files: [ 'stream.jsonl' ],
    pattern: /("(?:apiCallId|previousResponseId|model_call_id)"\s*:\s*")(?:[^"\\]|\\.)+(")/g,
} as const;

const PATTERN_RULES = new Set<string>(CHECKLIST.filter(item => item.scoredBy === 'patterns').map(item => item.id));

/** The files of an original run that aren't copied: the result is converted, and the result before a reparse is history */
const NOT_COPIED = new Set([ 'result.json', 'result.before-reparse.json' ]);

/** The fields of an original result.json the conversion maps, and the one it drops: when --rescore-checks last ran */
const MAPPED = new Set([
    'id', 'outcome', 'tsc', 'test', 'loading', 'skillReads', 'checks', 'tokens', 'durationMs', 'agentExitCode', 'timedOut',
    'testAttempts', 'unreachable', 'costUsd', 'tokensReported', 'credits', 'premiumRequests', 'totalNanoAiu', 'autoMode',
    'completedToolCalls', 'shellCommands', 'checksSandboxed', 'agentEnvironment', 'serverRequests', 'models',
    'modelAnswered', 'modelUnreported', 'agentFailure', 'agentVersion', 'rescored',
]);
const DROPPED = new Set([ 'checksRescored' ]);

/** The files of a run the judge is given, which the conversion mustn't change */
const JUDGED_FILES = new Set([ 'diff.patch', 'reply.md' ]);

const sha256Of = (file: string) => `sha256:${ createHash('sha256').update(readFileSync(file)).digest('hex') }`;

/** What ends a path in a log, a command or a JSON string */
const PATH_ENDS = '\\s"\'\\\\:;,)\\]}>`|&<=';

/** An absolute path in the home directory: the home itself, or a path in it, up to where a path ends */
const pathsIn = (home: string) => new RegExp(`${ escaped(home) }(?:/[^${ PATH_ENDS }]*)?(?=[${ PATH_ENDS }]|$)`, 'g');

/** The system's temporary directory of the user, as macOS names it */
const TEMPORARY_DIRECTORY = new RegExp(`(?:/private)?/var/folders/[^/${ PATH_ENDS }]+/[^/${ PATH_ENDS }]+/T(?=[/${ PATH_ENDS }]|$)`, 'g');

/** A path the conversion can't write relative to anything, since no run of the round names its working copy */
class NoBase extends Error {}

/**
 * `text` with every path in the home directory relative to `base`, the directory the paths were used from: one in it
 * as `./<path>`, `base` itself as `.`, and others as `../<path>`, with a trailing slash kept. The user's temporary
 * directory is `$TMPDIR`, and the owner a long listing shows is `user`. With how many of each it rewrote. Without a
 * base, it refuses a path in the home directory
 */
function relativeIn(text: string, base: string | undefined, { home, user }: Pick<ConversionContext, 'home' | 'user'>): { text: string, counts: Record<string, number> } {
    const counts: Record<string, number> = {};
    const counted = (rule: string) => {
        counts[rule] = (counts[rule] ?? 0) + 1;
    };
    const rewritten = text
        .replace(pathsIn(home), path => {
            if (base === undefined) {
                throw new NoBase(path);
            }
            counted('relative-path');
            const relativePath = posix.relative(base, path);
            const written = relativePath === '' ? '.' : relativePath === '..' || relativePath.startsWith('../') ? relativePath : `./${ relativePath }`;
            return path.endsWith('/') && ! written.endsWith('/') ? `${ written }/` : written;
        })
        .replace(TEMPORARY_DIRECTORY, () => {
            counted('temporary-directory');
            return '$TMPDIR';
        })
        .replace(new RegExp(`((?:^|\\n|\\\\n|")[-bcdlps][-rwxsStT]{9}[+.@]?\\s+\\d+\\s+)${ escaped(user) }(?=\\s)`, 'gm'), (_, listing: string) => {
            counted('listing-owner');
            return `${ listing }user`;
        });
    return { text: rewritten, counts };
}

/** A piece of a tool call's input, as Copilot streams it */
interface DeltaEvent {
    type: 'assistant.tool_call_delta';
    data: { toolCallId: string, inputDelta: string };
}

/** The JSON lines of a stream that stream a tool call's input in pieces, parsed, by their index, naming the run and the line of one that isn't JSON */
function deltaLinesOf(stream: string, run: string): Array<{ index: number, event: DeltaEvent }> {
    return stream.split('\n').flatMap((line, index) => {
        if (! line.includes('"assistant.tool_call_delta"')) {
            return [];
        }
        try {
            const event = JSON.parse(line) as { type?: string, data?: { toolCallId?: string, inputDelta?: string } };
            return event.type === 'assistant.tool_call_delta' && typeof event.data?.toolCallId === 'string' && typeof event.data.inputDelta === 'string' ? [ { index, event: event as DeltaEvent } ] : [];
        }
        catch (error) {
            throw new Error(`run ${ run }'s stream.jsonl, line ${ index + 1 }, isn't JSON: ${ (error as Error).message }`);
        }
    });
}

/**
 * A Copilot stream with each tool call's input, which it streams in pieces, rewritten whole, so a path split across two
 * pieces is rewritten too: the first piece holds the input, rewritten, and the others none. The lines of a call whose
 * input changes are written again, with JSON.stringify. Nothing reads the pieces
 */
function relativeDeltasIn(stream: string, run: string, base: string | undefined, context: Pick<ConversionContext, 'home' | 'user'>): { text: string, counts: Record<string, number> } {
    const lines = stream.split('\n');
    const calls = new Map<string, Array<{ index: number, event: DeltaEvent }>>();
    for (const piece of deltaLinesOf(stream, run)) {
        calls.set(piece.event.data.toolCallId, [ ...calls.get(piece.event.data.toolCallId) ?? [], piece ]);
    }
    const counts: Record<string, number> = {};
    for (const pieces of calls.values()) {
        const input = pieces.map(({ event }) => event.data.inputDelta).join('');
        const rewritten = relativeIn(input, base, context);
        if (rewritten.text !== input) {
            pieces.forEach(({ index, event }, position) => {
                event.data.inputDelta = position === 0 ? rewritten.text : '';
                lines[index] = JSON.stringify(event);
            });
            for (const [ rule, count ] of Object.entries(rewritten.counts)) {
                counts[rule] = (counts[rule] ?? 0) + count;
            }
        }
    }
    return { text: lines.join('\n'), counts };
}

/** The input of each tool call a Copilot stream streams in pieces, joined */
function deltaInputsOf(stream: string, run: string): string[] {
    const inputs = new Map<string, string>();
    for (const { event } of deltaLinesOf(stream, run)) {
        inputs.set(event.data.toolCallId, `${ inputs.get(event.data.toolCallId) ?? '' }${ event.data.inputDelta }`);
    }
    return [ ...inputs.values() ];
}

/** Adds up the counts of each rule */
const added = (...counts: Array<Record<string, number>>) => counts.reduce<Record<string, number>>((total, each) => {
    for (const [ rule, count ] of Object.entries(each)) {
        total[rule] = (total[rule] ?? 0) + count;
    }
    return total;
}, {});

/**
 * The line, counting from 1, where `text` still names the user: by their home directory, as a path, or encoded as agents
 * name directories after one, with dashes, or as a URL or a JSON escape does; by the user's temporary directory; or by
 * their name, as a word of its own. A name in a word or an e-mail address, such as `someone.else@…`, isn't the user's
 */
function lineNamingUser(text: string, { home, user }: Pick<ConversionContext, 'home' | 'user'>): number | undefined {
    // the home, in each form, where it ends: not /home/someonelse for /home/someone
    const forms = [ home, home.replaceAll('/', '-'), home.replaceAll('/', '%2f'), home.replaceAll('/', '\\u002f') ]
        .map(form => new RegExp(`${ escaped(form) }(?=[/\\-%.@${ PATH_ENDS }]|$)`, 'i'));
    const named = new RegExp(`(?<![\\w.@-])${ escaped(user) }(?![\\w.@-])`);
    const temporary = new RegExp(TEMPORARY_DIRECTORY.source);
    const index = text.split('\n').findIndex(line => forms.some(form => form.test(line)) || named.test(line) || temporary.test(line));
    return index === -1 ? undefined : index + 1;
}

/** `text`, the contents of a run's file named `file`, with what the redactions of that file find replaced, and how many values each replaced */
function redactedIn(text: string, file: string, redactions: ConversionContext['redactions']): { text: string, counts: Record<string, number> } {
    const counts: Record<string, number> = {};
    const redacted = redactions.filter(({ files }) => files.includes(file)).reduce((result, { rule, pattern }) => result.replace(pattern, (_, before: string, after: string) => {
        counts[rule] = (counts[rule] ?? 0) + 1;
        return `${ before }[redacted: ${ rule }]${ after }`;
    }), text);
    return { text: redacted, counts };
}

/** A directory's files, at any depth, relative to it; it refuses a link, which would leave its target out of the manifest */
function filesIn(directory: string): string[] {
    const entries = readdirSync(directory, { recursive: true, withFileTypes: true });
    const link = entries.find(entry => entry.isSymbolicLink());
    if (link) {
        throw new Error(`${ join(link.parentPath, link.name) } is a link, which the conversion doesn't follow, and the manifest would leave out`);
    }
    return entries
        .filter(entry => entry.isFile())
        .map(entry => relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/'))
        .sort();
}

/** A field every result.json of the converted rounds has, though the original format had it optional */
function required<T>(value: T | undefined, field: string, run: string): T {
    if (value === undefined) {
        throw new Error(`run ${ run }'s result.json has no ${ field }, which the results format requires`);
    }
    return value;
}

function loadingOf(record: OriginalRecord, layout: string): RunRecord['loading'] {
    if (layout === 'none') {
        return { verdict: 'n/a', why: 'the packages shipped no skills', needed: [], read: [], missing: [] };
    }
    const loading = required(record.loading, 'loading', record.id);
    const why = loading.missing.length > 0
        ? `didn't read ${ loading.missing.join(', ') }`
        : loading.right ? 'read every skill file the case needs' : 'read a skill file, though the case needs none';
    return { verdict: loading.right ? 'pass' : 'fail', why, needed: loading.needed, read: loading.read, missing: loading.missing };
}

/** A run's result.json in the results format */
export function convertedRecord(planned: OriginalRun, record: OriginalRecord): RunRecord {
    if (record.id !== planned.id) {
        throw new Error(`run ${ planned.id }'s result.json is run ${ record.id }'s`);
    }
    if ('model' in record) {
        throw new Error(`run ${ record.id }'s result.json has the legacy model field, which nothing reads any more`);
    }
    const unknown = Object.keys(record).filter(field => ! MAPPED.has(field) && ! DROPPED.has(field));
    if (unknown.length > 0) {
        throw new Error(`run ${ record.id }'s result.json has ${ unknown.join(', ') }, which the conversion doesn't know what to do with`);
    }
    if (record.unreachable.length > 0) {
        throw new Error(`run ${ record.id }'s result.json names the URLs it couldn't reach, ${ record.unreachable.join(', ') }, where the results format names the APIs`);
    }
    return validated(RunRecord, {
        id: record.id, agent: planned.agent, case: planned.request, repeat: planned.repeat,
        outcome: record.outcome,
        agentFailure: record.agentFailure ?? null,
        agentExitCode: record.agentExitCode, timedOut: record.timedOut, durationMs: record.durationMs,
        tsc: record.tsc, test: record.test, testAttempts: record.testAttempts, unreachable: [],
        trace: {
            agentVersion: record.agentVersion, models: record.models,
            modelAnswered: required(record.modelAnswered, 'modelAnswered', record.id), modelUnreported: record.modelUnreported,
            autoMode: record.autoMode ?? null,
            completedToolCalls: required(record.completedToolCalls, 'completedToolCalls', record.id),
            shellCommands: required(record.shellCommands, 'shellCommands', record.id),
            skillReads: record.skillReads,
        },
        usage: {
            credits: record.credits ?? null, premiumRequests: record.premiumRequests ?? null, nanoAiu: record.totalNanoAiu ?? null,
            costUsd: record.costUsd ?? null, tokens: record.tokensReported ? record.tokens : null,
        },
        loading: loadingOf(record, planned.layout),
        // the reviewer-only items' n/a are placeholders the patterns left, not verdicts
        verdicts: record.checks.filter(check => PATTERN_RULES.has(check.item)).map(({ item, verdict, evidence }) => ({ rule: item, by: 'patterns', verdict, evidence })),
        environment: {
            agent: required(record.agentEnvironment, 'agentEnvironment', record.id),
            checksSandboxed: required(record.checksSandboxed, 'checksSandboxed', record.id),
            serverRequests: required(record.serverRequests, 'serverRequests', record.id),
        },
        rescored: record.rescored ?? null,
    }, `the conversion of run ${ record.id }'s result.json`);
}

/** Each @serenity-js package's npm integrity hash, as the saved lockfile installed it from its tarball */
function integritiesOf(lockfile: string): Record<string, string> {
    const { packages } = JSON.parse(readFileSync(lockfile, 'utf8')) as { packages: Record<string, { resolved?: string, integrity?: string }> };
    return Object.fromEntries(Object.entries(packages)
        .filter(([ path, entry ]) => path.startsWith('node_modules/@serenity-js/') && entry.resolved?.startsWith('file:') && entry.integrity)
        .map(([ path, entry ]) => [ path.slice('node_modules/'.length), entry.integrity! ]));
}

/**
 * Converts the round in `original`, whose results are in `original/pilot/`, into `out`, a results directory for each
 * layout the round ran, and returns what it wrote, with the manifest of every original file. It refuses a run whose
 * stream, parsed again, as recorded or as redacted, doesn't give the skill reads its result recorded; a field of a
 * result.json it has no place for, or one of another run; the reviewer's verdicts on a run it doesn't convert; a link
 * in the round; a serenity-js checkout outside the home directory; and a redaction that would corrupt what it copies.
 */
export function convertRound(original: string, out: string, context: ConversionContext): ConvertedRound {
    for (const { rule, pattern } of context.redactions) {
        // a pattern that isn't global replaces only its first match, and one without two groups replaces the match with the input
        if (! pattern.global || pattern.sticky || new RegExp(`${ pattern.source }|`).exec('')!.length !== 3) {
            throw new Error(`the redaction ${ rule } has to be a global pattern, with the value between its two groups`);
        }
    }
    const mode = join(original, 'pilot');
    const store = new Results(mode);
    const plan = store.plan();
    const scores = store.scores();
    const recorded = store.conditions();
    if (recorded?.shared.serenityJs?.commit === undefined || recorded.shared.template?.commit === undefined || recorded.shared.apiServer === undefined) {
        throw new Error(`${ mode }'s conditions.json doesn't record serenity-js's commit, the template's and the local API server's port, which the converted conditions.json has to`);
    }
    const fixturesFile = join(mode, 'fixtures.json');
    const fixtures = existsSync(fixturesFile) ? parseJson(readFileSync(fixturesFile, 'utf8'), fixturesFile) as { serenityJs?: { clone?: unknown } } | null : undefined;
    const absolute = typeof fixtures?.serenityJs?.clone === 'string' ? fixtures.serenityJs.clone : join(context.home, 'serenity-js');
    // as the paths are recorded, without resolving links
    const clone = relative(context.home, absolute).split(sep).join('/');
    if (clone === '' || isAbsolute(clone) || clone.split('/').includes('..')) {
        throw new Error(`the round's serenity-js checkout, ${ absolute }, isn't in the home directory, ${ context.home }, which the converted conditions.json records it from`);
    }
    // the reviewer's verdicts on a run without a result, which no results directory would keep
    const convertedIds = new Set(plan.filter(run => (LAYOUTS as readonly string[]).includes(run.layout) && store.hasResult(run.id)).map(run => run.id));
    const lost = Object.entries(scores).filter(([ id ]) => ! convertedIds.has(id)).flatMap(([ id, verdicts ]) => Object.entries(verdicts).filter(([ item, value ]) => asVerdict(value, `${ item } of run ${ id }`)).map(([ item ]) => `${ id }'s ${ item }`));
    if (lost.length > 0) {
        throw new Error(`the reviewer gave verdicts on runs without a result, which the conversion would lose: ${ lost.join(', ') }`);
    }
    const filesystem = nodeFilesystem();
    const template = basename(context.templateRepository);
    const manifest = new Map<string, ManifestEntry>(filesIn(original).map(path => [ path, { path, sha256: sha256Of(join(original, path)), as: 'originals only', to: [] } ]));
    const mark = (path: string, as: ManifestEntry['as'], to: string) => {
        const entry = manifest.get(path)!;
        entry.as = as;
        entry.to.push(to);
    };

    // the work directory the runs had their working copies in, as their streams and commands name it, which the paths
    // they used are rewritten relative to: each run's from its working copy, and a lockfile's from its layout's project
    const named = plan.filter(run => convertedIds.has(run.id)).flatMap(run => {
        const stream = store.run(run.id).read('stream') ?? '';
        const text = [ stream, ...deltaInputsOf(stream, run.id), ...(store.result(run.id).shellCommands ?? []) ].join('\n');
        return [ ...text.matchAll(new RegExp(`${ escaped(context.home) }/([^/${ PATH_ENDS }]+)/runs/${ escaped(run.id) }`, 'g')) ].map(match => match[1]);
    });
    const directories = [ ...new Set(named) ];
    if (directories.length > 1) {
        throw new Error(`the round's runs had their working copies in ${ directories.length } work directories, ${ directories.join(', ') }, and a round's runs have one`);
    }
    // without one, there's nothing to write the paths relative to, so a path in the home directory is refused
    const work = directories.length === 1 ? join(context.home, directories[0]) : undefined;
    const runDirectory = (id: string) => work === undefined ? undefined : join(work, 'runs', id);
    const relativeAt = <T>(path: string, rewrite: () => T): T => {
        try {
            return rewrite();
        }
        catch (error) {
            if (error instanceof NoBase) {
                throw new Error(`${ path } names ${ error.message }, but no run of the round names its working copy, which the conversion writes the paths relative to`);
            }
            throw error;
        }
    };
    // everything archived is checked for the user's name and home, so the archive can be published
    const refuseNamingUser = (text: string, path: string) => {
        const line = lineNamingUser(text, context);
        if (line !== undefined) {
            throw new Error(`${ path } still names the user ${ context.user }, on line ${ line }`);
        }
    };

    const layouts: Record<string, number> = {};
    for (const layout of LAYOUTS) {
        const runs = plan.map((run, index) => ({ run, order: index + 1 })).filter(({ run }) => run.layout === layout && store.hasResult(run.id));
        if (runs.length === 0) {
            continue;
        }
        const results = new ResultsDirectory(join(out, layout), filesystem);
        const planned: PlannedRun[] = runs.map(({ run, order }) => ({ id: run.id, agent: run.agent, case: run.request, repeat: run.repeat, order }));
        results.savePlan(planned);
        mark('pilot/mapping.json', 'converted', `${ layout }/plan.json`);

        const records = runs.map(({ run }) => {
            const recordedResult = store.result(run.id);
            const base = runDirectory(run.id);
            const recordedConverted = convertedRecord(run, recordedResult);
            const converted = relativeAt(`pilot/runs/${ run.id }/result.json`, () => ({ ...recordedConverted, trace: { ...recordedConverted.trace, shellCommands: recordedConverted.trace.shellCommands.map(command => relativeIn(command, base, context).text) } }));
            refuseNamingUser(JSON.stringify(converted, null, 2), `pilot/runs/${ run.id }/result.json`);
            const archivedFile = (text: string, file: string) => relativeAt(`pilot/runs/${ run.id }/${ file }`, () => {
                const redacted = redactedIn(text, file, context.redactions);
                const deltas = file === 'stream.jsonl' ? relativeDeltasIn(redacted.text, run.id, base, context) : { text: redacted.text, counts: {} };
                const relative = relativeIn(deltas.text, base, context);
                return { text: relative.text, counts: added(redacted.counts, deltas.counts, relative.counts) };
            });
            const stream = store.run(run.id).read('stream');
            const readsOf = (text: string | undefined) => text === undefined ? undefined : adapterOf(run.agent).parseStream(text, { timedOut: recordedResult.timedOut, skills: context.skills }).skillReads;
            // the stream as recorded, and as the redactions leave it, which is the one archived
            const archived = stream === undefined ? undefined : archivedFile(stream, 'stream.jsonl').text;
            if (! isDeepStrictEqual(converted.trace.skillReads, recordedResult.skillReads) || [ stream, archived ].some(text => ! isDeepStrictEqual(readsOf(text), recordedResult.skillReads))) {
                throw new Error(`run ${ run.id }'s stream, parsed again, doesn't give the skill reads its result.json recorded`);
            }
            results.saveResult(converted);
            mark(`pilot/runs/${ run.id }/result.json`, 'converted', `${ layout }/runs/${ run.id }/result.json`);
            for (const file of filesIn(store.run(run.id).directory).filter(name => ! NOT_COPIED.has(name))) {
                const from = `pilot/runs/${ run.id }/${ file }`;
                const to = `${ layout }/runs/${ run.id }/${ file }`;
                // a run's directory that's a link leads outside the round, which the manifest doesn't list
                if (! manifest.has(from)) {
                    throw new Error(`${ from } isn't a file of the round's own, which the manifest lists: is pilot/runs/${ run.id } a link?`);
                }
                mkdirSync(dirname(join(out, to)), { recursive: true });
                const raw = readFileSync(join(original, from));
                const content = raw.toString('utf8');
                const { text, counts } = archivedFile(content, file);
                // the judge is given a run's diff and reply, as the reviewer reviewed them, so they're archived as they are
                if (JUDGED_FILES.has(file) && text !== content) {
                    throw new Error(`${ from } has what the conversion would rewrite, ${ Object.keys(counts).join(', ') }, which would change what the judge is given and the reviewer reviewed`);
                }
                refuseNamingUser(text, from);
                if (text !== content && ! Buffer.from(content, 'utf8').equals(raw)) {
                    throw new Error(`${ from } isn't UTF-8 text, which a redaction could write back as it was`);
                }
                if (text === content) {
                    copyFileSync(join(original, from), join(out, to));
                    mark(from, 'copied', to);
                }
                else {
                    writeFileSync(join(out, to), text);
                    mark(from, 'redacted', to);
                    Object.assign(manifest.get(from)!, { redacted: counts, redactedSha256: sha256Of(join(out, to)) });
                }
            }
            return converted;
        });

        const reviews = validated(Reviews, Object.fromEntries(runs.flatMap(({ run }) => {
            const given = Object.entries(scores[run.id] ?? {}).flatMap(([ item, value ]) => {
                const verdict = asVerdict(value, `${ item } of run ${ run.id }`);
                return verdict ? [ [ item, { verdict, heldOut: ! context.guide.cites(run.id, item) } ] as const ] : [];
            });
            return given.length > 0 ? [ [ run.id, Object.fromEntries(given) ] ] : [];
        })), `the conversion of ${ layout }'s reviews`);
        if (Object.keys(reviews).length > 0) {
            results.saveReviews(reviews);
            mark('pilot/review/scores.json', 'converted', `${ layout }/reviews.json`);
        }

        const lockfile = results.lockfile(template);
        mkdirSync(dirname(lockfile), { recursive: true });
        const savedLockfile = `pilot/layouts/${ layout }/package-lock.json`;
        const recordedLockfile = readFileSync(join(original, savedLockfile), 'utf8');
        // the file: paths of the tarballs, from the project the lockfile was saved in
        const archivedLockfile = relativeAt(savedLockfile, () => relativeIn(recordedLockfile, work === undefined ? undefined : join(work, 'layouts', layout, 'project'), context));
        refuseNamingUser(archivedLockfile.text, savedLockfile);
        if (archivedLockfile.text === recordedLockfile) {
            copyFileSync(join(original, savedLockfile), lockfile);
            mark(savedLockfile, 'copied', relative(out, lockfile));
        }
        else {
            writeFileSync(lockfile, archivedLockfile.text);
            mark(savedLockfile, 'redacted', relative(out, lockfile));
            Object.assign(manifest.get(savedLockfile)!, { redacted: archivedLockfile.counts, redactedSha256: sha256Of(lockfile) });
        }

        const agents = [ ...new Set(runs.map(({ run }) => run.agent)) ];
        results.saveConditions(validated(Conditions, {
            packages: {
                kind: 'checkouts',
                checkouts: [ { path: clone, commit: recorded.shared.serenityJs.commit } ],
                tarballs: integritiesOf(lockfile),
            },
            skills: { shipped: layout !== 'none', hash: recorded.shared.skills[layout], hidden: context.hidden },
            specs: {
                commit: context.specsCommit,
                cases: Object.fromEntries([ ...new Set(planned.map(run => run.case)) ].sort().map(name => [ name, { request: context.requestHashes[name], rules: context.rulesHash } ])),
            },
            templates: { [context.templateRepository]: recorded.shared.template.commit },
            lockfiles: { [template]: context.hashOf(lockfile) },
            apiServer: recorded.shared.apiServer,
            agents: Object.fromEntries(agents.map(agent => [ agent, recorded.agents[agent] ])),
        }, `the conversion of ${ layout }'s conditions.json`));
        mark('pilot/conditions.json', 'converted', `${ layout }/conditions.json`);
        if (manifest.has('pilot/fixtures.json')) {
            mark('pilot/fixtures.json', 'converted', `${ layout }/conditions.json`);
        }

        results.saveSummary(Summary.of(records, reviews));
        // every converted file read back through its schema, as calibration and the summary will read it
        results.plan();
        results.conditions();
        results.reviews();
        planned.forEach(each => results.result(each.id));
        layouts[layout] = runs.length;
    }

    const entries = [ ...manifest.values() ];
    for (const entry of entries.filter(each => each.as === 'copied' || each.as === 'redacted')) {
        for (const to of entry.to) {
            if (sha256Of(join(out, to)) !== (entry.redactedSha256 ?? entry.sha256)) {
                throw new Error(`${ to } isn't byte for byte the ${ entry.as === 'redacted' ? 'redacted copy of' : 'original' } ${ entry.path }`);
            }
        }
    }
    writeJsonTo(filesystem, join(out, 'manifest.json'), entries);
    return { name: basename(original), layouts, manifest: entries };
}

/**
 * What makes the converted conditions' request hashes true of the recorded runs: each request is its case, with its
 * prompt in prompt.md, its fixture as its project's fixture/, its reference solution as expected/, and the items of the
 * checklist it exercises as its rules. Every way one isn't, or none.
 */
export function casesAreRequests(specs: Specs, requests: readonly Request[], { root, hashOf }: { root: string, hashOf: (path: string) => string }): string[] {
    return requests.flatMap(request => {
        const found = specs.cases.get(request.id);
        if (found === undefined) {
            return [ `request ${ request.id } has no case` ];
        }
        const project = specs.projects.get(found.definition.project);
        const fixture = request.fixture === undefined ? undefined : hashOf(join(root, 'fixtures', request.fixture));
        const exercised = CHECKLIST.filter(item => exercises(request.id, item.id)).map(item => item.id).sort();
        return [
            ...(found.prompt === `${ request.prompt }\n` ? [] : [ `request ${ request.id }'s prompt isn't its case's prompt.md` ]),
            ...(fixture === (project?.fixture === undefined ? undefined : hashOf(project.fixture)) ? [] : [ `request ${ request.id }'s fixture isn't its case's project's fixture/` ]),
            ...(hashOf(join(root, 'fixtures', 'reference-solutions', request.id)) === hashOf(found.expected) ? [] : [ `request ${ request.id }'s reference solution isn't its case's expected/` ]),
            ...(isDeepStrictEqual([ ...found.definition.rules ].sort(), exercised) ? [] : [ `request ${ request.id } exercises ${ exercised.length > 0 ? `the checklist's items ${ exercised.join(', ') }` : "none of the checklist's items" }, and its case lists the rules ${ [ ...found.definition.rules ].sort().join(', ') }` ]),
        ];
    });
}

import type { CalibrationProtocol } from './protocol.ts';
import type { CalibrationReport } from './report.ts';
import { Share } from './share.ts';
import { Verdict, type VerdictName } from './verdict.ts';

/** The Items table's columns of the examples the judge got right, when the rules are a specs directory's */
const EXAMPLE_COLUMNS: ReadonlyArray<{ heading: string, verdict: VerdictName }> = [
    { heading: 'Pass examples right', verdict: 'pass' },
    { heading: 'Fail examples right', verdict: 'fail' },
    { heading: 'N/a examples right', verdict: 'n/a' },
];

/** The examples of each item, with each session's reason, for the reviewer to read; none without examples */
function examplesSection(report: CalibrationReport): string[] {
    if (! report.examples) {
        return [];
    }
    return [
        '## The examples',
        '',
        ...(report.examples.length === 0 ? [ 'None.', '' ] : report.items.flatMap(({ item }) => {
            const ofItem = report.examples!.filter(example => example.rule === item);
            return ofItem.length === 0 ? [] : [
                `### ${ item }`,
                '',
                ...ofItem.flatMap(example => [
                    `- **${ example.path }**${ example.isRight() ? '' : ' (wrong)' }: it should ${ example.expected === Verdict.notApplicable ? 'be n/a' : example.expected }, and the judge says ${ example.ballot.result }`,
                    ...example.ballot.reasons().map(reason => `  - ${ reason.replaceAll('\n', ' ') }`),
                ]),
                '',
            ];
        })),
    ];
}

/** calibration.md: the item-by-item table first, then the rounds, the confusion, every disagreement, the examples, and the cost. */
export function renderCalibration(report: CalibrationReport, protocol: CalibrationProtocol): string {
    const verdictCounts = (counts: Record<VerdictName, number>) => `${ counts.pass } / ${ counts.fail } / ${ counts['n/a'] }`;
    const columns = report.hasExamples() ? EXAMPLE_COLUMNS : [];
    const covers = report.hasExamples() ? 'It covers every rule of the specs directory.' : 'It covers every rule of the checklist.';
    return [
        '# Calibrating the judge',
        '',
        `The judge is ${ report.judge.agent } ${ report.judge.version }, with ${ report.judge.model }, compared with the reviewer's verdicts in each round's review/scores.json.`,
        report.rules.all ? covers : `It covers only these rules: ${ report.rules.judged.join(', ') }.`,
        `Each run is judged by ${ protocol.sessionsPerRun } sessions, and their majority is compared. A verdict is held out when review-guide.md doesn't cite its run under a section that names its item.`,
        ...(report.hasExamples() ? [ `Each example of a rule the judge scores is judged by ${ protocol.sessionsPerRun } sessions too, on that rule alone, and their majority is compared with the verdict its directory says.` ] : []),
        `An item is calibrated when the judge agrees with at least ${ protocol.agreement * 100 }% of at least ${ protocol.minHeldOut } held-out verdicts, among which the reviewer failed it at least ${ protocol.minFails } times and passed it at least ${ protocol.minPasses } times, and the judge fails at least ${ protocol.caught.words } of the runs the reviewer failed.`,
        `With fewer than ${ protocol.minFails } held-out fails, an item is calibrated against false alarms only; with fewer than ${ protocol.minPasses } held-out passes, against misses only.`,
        ...(report.hasExamples() ? [ "An item short on held-out fails is calibrated when the judge gets every one of its fail examples right, and one short on held-out passes when it gets every one of its pass examples right; an item short on both needs both. An item with no examples of a verdict it's short on stays calibrated against false alarms, or misses, only." ] : []),
        '',
        '## Items',
        '',
        `| Item | Reviewer: pass / fail / n/a | Agreement | Held out | Reviewer's fails caught | Held-out fails caught | Held-out passes kept | Sessions unanimous | ${ columns.map(({ heading }) => `${ heading } | `).join('') }Status |`,
        `|---|---|---|---|---|---|---|---|${ columns.map(() => '---|').join('') }---|`,
        ...report.items.map(item => `| ${ item.item } | ${ verdictCounts(item.reviewer) } | ${ item.agreement } | ${ item.heldOut } | ${ item.failsCaught } | ${ item.heldOutFailsCaught } | ${ item.heldOutPassesKept } | ${ item.unanimous } | ${ columns.map(({ verdict }) => `${ item.examples?.[verdict] ?? Share.of(0, 0) } | `).join('') }${ item.status }: ${ item.why } |`),
        '',
        '## Rounds',
        '',
        '| Round | Agreement | Held out |',
        '|---|---|---|',
        ...report.rounds.map(round => `| ${ round.round } | ${ round.agreement } | ${ round.heldOut } |`),
        '',
        '## Where the judge differs',
        '',
        'A split is three verdicts without a majority; an incomplete result is fewer than half of the sessions agreeing, since the others left no verdict. Both count against the agreement.',
        '',
        '| Item | Reviewer pass, judge fail | Reviewer fail, judge pass | Either n/a | Split | Incomplete | Missing |',
        '|---|---|---|---|---|---|---|',
        ...report.items.map(({ item, confusion }) => `| ${ item } | ${ confusion.reviewerPassJudgeFail } | ${ confusion.reviewerFailJudgePass } | ${ confusion.otherNa } | ${ confusion.split } | ${ confusion.incomplete } | ${ confusion.missing } |`),
        '',
        '## Every disagreement',
        '',
        ...(report.disagreements.length === 0 ? [ 'None.', '' ] : report.items.flatMap(({ item }) => {
            const ofItem = report.disagreements.filter(disagreement => disagreement.item === item);
            return ofItem.length === 0 ? [] : [
                `### ${ item }`,
                '',
                ...ofItem.flatMap(disagreement => [
                    `- **${ disagreement.round } ${ disagreement.run }**${ disagreement.heldOut ? '' : ' (cited by the guide)' }: the reviewer says ${ disagreement.reviewer }, the judge ${ disagreement.judge }`,
                    ...disagreement.reasons.map(reason => `  - ${ reason.replaceAll('\n', ' ') }`),
                ]),
                '',
            ];
        })),
        ...examplesSection(report),
        '## Sessions',
        '',
        `${ report.sessions.sessions } sessions, ${ report.sessions.retried } of them retried, ${ report.sessions.withoutVerdicts } left no verdicts the harness could use. They used ${ Math.round(report.sessions.credits * 100) / 100 } credits, and took ${ Math.round(report.sessions.durationMs / 60_000) } minutes.`,
        '',
        ...(report.withoutProject.length === 0 ? [] : [
            '## Runs judged from their diff alone',
            '',
            "Their project couldn't be rebuilt, so the judge had what the reviewer's packet had: the request, the diff and the reply.",
            '',
            ...report.withoutProject.map(({ round, run: id, reason }) => `- ${ round } ${ id }: ${ reason }`),
            '',
        ]),
    ].join('\n');
}

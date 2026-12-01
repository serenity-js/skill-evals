// Reads the event streams of Kiro and GitHub Copilot CLI: which skill files each run read, and what it cost.
//
// Copilot's JSONL, from `copilot -p --output-format json`, has the session events that the Copilot SDK documents at
// https://docs.github.com/en/copilot/how-tos/copilot-sdk/use-copilot-sdk/streaming-events: each a `type` and a `data`
// payload, such as tool.execution_start and tool.execution_complete, and a final `result` record. Kiro's format isn't
// documented, beyond "one JSON object per line"; parseKiroStream follows the streams the pilot recorded, which are
// the Agent Client Protocol (ACP) in JSONL. Both parsers refuse a stream they don't recognise, so a format that differs
// from what they assume stops the scoring instead of counting as a run that read no skills. A read only counts when
// its tool call succeeded: a tool.execution_complete with `success: true`, and exit code 0 for a shell command, in
// Copilot's stream; a tool call whose last status is completed in Kiro's. The Kiro fixtures are the pilot's streams,
// trimmed. Copilot's recorded streams are copilot-cli.smoke-e3c01675.jsonl, a run with tool calls under Copilot 1.0.114,
// and copilot-cli.smoke-349396b6.jsonl, a session that failed before it started. copilot-cli.synthetic.jsonl is written
// by hand, in the recorded events' shapes, and keeps what 1.0.114 doesn't send but its documentation does:
// assistant.usage events, with their tokens. 1.0.114 names the model in model.call_start and
// session.auto_mode_resolved instead, and reports no tokens.
import { posix } from 'node:path';

import type { SkillDirectories } from './skill-directories.ts';

export type ReadVia = 'read' | 'skill-tool' | 'shell';

export interface SkillRead {
    /** The skill file, as `<skill>/<file>`, e.g. `serenity-js-screenplay/references/tasks.md` */
    file: string;
    via: ReadVia;
}

export interface Tokens {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
}

export interface AutoMode {
    chosenModel: string;
    /** The models the plan has: with more than one, the choice mattered */
    availableModels: string[];
}

export interface Trace {
    skillReads: SkillRead[];
    tokens: Tokens;
    /**
     * Every model the stream says answered the run, in the order it first names them; none when it doesn't say.
     * With a pin of "auto", the agent picks the model, and may pick more than one, such as for a subagent.
     */
    models: string[];
    /** Whether a model answered at all: for Copilot, at least one assistant.usage or assistant.message event */
    modelAnswered: boolean;
    /** The agent's version, when the stream records it, or '' */
    agentVersion: string;
    /** What the agent estimates the run cost, in US dollars, or `undefined` when its stream doesn't report a cost */
    costUsd: number | undefined;
    /** Whether the stream reports tokens; Kiro's doesn't, so its tokens stay 0 */
    tokensReported: boolean;
    /** The credits the session used, as Kiro reports them, or `undefined` for an agent that doesn't */
    credits: number | undefined;
    /** Copilot's premium requests, from its result record, or `undefined` for an agent that doesn't report them */
    premiumRequests: number | undefined;
    /** Copilot's total nano AIUs, as its last session.usage_checkpoint reports them, unconverted, or `undefined` */
    totalNanoAiu: number | undefined;
    /** What Copilot's auto mode chose, and the models it could choose from, when the pin is "auto" and the stream says */
    autoMode: AutoMode | undefined;
    /** How many tool calls completed, or succeeded */
    completedToolCalls: number;
    /** The shell commands of the calls that completed, in order */
    shellCommands: string[];
    /** What the agent said at the end, after its last tool call, such as its report and suggestions, or '' */
    reply: string;
}

interface ToolCall {
    name: string;
    input: Record<string, unknown>;
    /** The call got a result, and the result isn't an error */
    succeeded: boolean;
}

// ---------------------------------------------------------------------------------------------------------------------
// Skill files: the files in the skill directories a parser is given, which skill-directories.ts recognises

// the commands that print a file's contents; sed only with -n, which prints the lines it selects
const READERS = new Set([ 'cat', 'head', 'tail', 'less', 'more', 'bat' ]);

/** Whether a command, by its name and arguments, prints a file's contents: sed only when it's quiet, and changes nothing */
function readsContents(command: string, args: readonly string[]): boolean {
    if (command !== 'sed') {
        return READERS.has(command);
    }
    const flags = args.filter(arg => /^-[a-zA-Z]+$/.test(arg)).join('');
    const quiet = flags.includes('n') || args.includes('--quiet') || args.includes('--silent');
    const inPlace = flags.includes('i') || args.some(arg => /^(-i|--in-place)/.test(arg));
    return quiet && ! inPlace;
}

/** A word, an operator that ends a command, or a redirection, from file descriptor `fd`, whose target is the next word */
type Token = { word: string } | { operator: string } | { redirect: string, fd: string | undefined };

// the longest first, so that && isn't read as two &s; a backtick opens or closes a command substitution
const OPERATORS = [ '&&', '||', ';;', ';', '|&', '|', '&', '\n', '(', ')', '`' ];

// a redirection; <<< and << are read apart, as a here-string and a heredoc
const REDIRECTION = /^(&>>?|>>|>\||>&|>|<&|<>|<)/;

// the characters a backslash takes the meaning of, outside quotes; before any other, as in a Windows path, it stays as it is
const ESCAPED = new Set([ ' ', '\t', '"', "'", '\\', '$', '`', '&', ';', '|', '(', ')', '<', '>', '#', '*', '?', '{', '}', '[', ']', '!' ]);

/**
 * A command's words, operators and redirections, as a shell splits them:
 * - a quoted argument stays one word, with its quotes taken off, so a directory with a space in it is one argument, and
 *   so does a word with an escaped space. A backslash before a newline continues the line, and a backslash before any
 *   other character a shell doesn't treat specially, as in a Windows path, stays as it is
 * - a command substitution, `$(…)` or backticks, is read as the commands it runs, in double quotes too
 * - a comment, from a # that starts a word to the end of its line, and a heredoc's body, up to its delimiter, are left
 *   out, so the apostrophes in either aren't taken for quotes
 * - a command with a quote that never closes is split with its quotes as they are, rather than read as one long word
 */
function tokensOf(command: string, quoting = true): Token[] {
    const tokens: Token[] = [];
    let word: string | undefined;
    let quote: string | undefined;
    // whether the line is inside an arithmetic expression, as `$((1 <<` is, where << shifts rather than starts a heredoc
    let inArithmetic = false;
    // the command substitutions opened in double quotes, each with the quoted word it's in, and the parentheses opened in it
    const substitutions: Array<{ closedBy: string, word: string | undefined, depth: number }> = [];
    // the delimiters of the heredocs started on the current line, whose bodies follow it, and whether each takes tabs off
    const heredocs: Array<{ delimiter: string, tabs: boolean }> = [];
    const end = () => {
        if (word !== undefined) {
            tokens.push({ word });
        }
        word = undefined;
    };
    for (let index = 0; index < command.length; index++) {
        const character = command[index];
        if (character === '\n') {
            inArithmetic = false;
        }
        if (quote === "'") {
            if (character === quote) {
                quote = undefined;
            }
            else {
                word += character;
            }
            continue;
        }
        if (quote === '"') {
            const opens = command.startsWith('$(', index) && ! command.startsWith('$((', index) ? '$(' : character === '`' ? '`' : undefined;
            if (opens) {
                substitutions.push({ closedBy: opens === '$(' ? ')' : '`', word, depth: 0 });
                word = undefined;
                quote = undefined;
                tokens.push({ operator: opens === '$(' ? '(' : '`' });
                index += opens.length - 1;
            }
            else if (character === '\\' && [ '"', '\\', '$', '`', '\n' ].includes(command[index + 1])) {
                word += command[index + 1] === '\n' ? '' : command[index + 1];
                index++;
            }
            else if (character === quote) {
                quote = undefined;
            }
            else {
                word += character;
            }
            continue;
        }
        if (character === '\\' && index + 1 < command.length) {
            const next = command[index + 1];
            if (next === '\n') {
                index++;
            }
            else if (ESCAPED.has(next)) {
                word = (word ?? '') + next;
                index++;
            }
            else {
                word = (word ?? '') + character;
            }
            continue;
        }
        if (command.startsWith('((', index)) {
            inArithmetic = true;
        }
        else if (command.startsWith('))', index)) {
            inArithmetic = false;
        }
        // a here-string, <<<text, redirects its text, which is no file, to the command; its three <s go together, so
        // the last two can't start a heredoc
        if (command.startsWith('<<<', index)) {
            end();
            tokens.push({ redirect: '<<<', fd: undefined });
            index += 2;
            continue;
        }
        // a heredoc, <<EOF, <<'EOF', <<\EOF or <<-EOF: its body, the lines after this one up to its delimiter, is text
        if (command.startsWith('<<', index) && ! inArithmetic) {
            const heredoc = /^<<(-?)\s*\\?(["']?)([\w.-]+)\2/.exec(command.slice(index, index + 256));
            if (heredoc) {
                end();
                heredocs.push({ delimiter: heredoc[3], tabs: heredoc[1] === '-' });
                index += heredoc[0].length - 1;
                continue;
            }
        }
        if (character === '\n' && heredocs.length > 0) {
            end();
            tokens.push({ operator: '\n' });
            let next = index + 1;
            for (const { delimiter, tabs } of heredocs.splice(0)) {
                while (next < command.length) {
                    const newline = command.indexOf('\n', next);
                    const bodyLine = command.slice(next, newline === -1 ? command.length : newline);
                    next = newline === -1 ? command.length : newline + 1;
                    if ((tabs ? bodyLine.replace(/^\t+/, '') : bodyLine) === delimiter) {
                        break;
                    }
                }
            }
            index = next - 1;
            continue;
        }
        // a # that starts a word starts a comment, to the end of its line, whose apostrophes are no quotes
        if (character === '#' && word === undefined) {
            const newline = command.indexOf('\n', index);
            index = (newline === -1 ? command.length : newline) - 1;
            continue;
        }
        if (quoting && (character === '"' || character === "'")) {
            quote = character;
            word ??= '';
            continue;
        }
        // a redirection, right after a word too, as in a.md>b.md, and from a file descriptor, such as 2>, which is no
        // word; >&2 and <&0 duplicate a descriptor, and have no file
        const redirection = '<>&'.includes(character) ? REDIRECTION.exec(command.slice(index, index + 3)) : null;
        if (redirection && ! inArithmetic) {
            const fd = word !== undefined && /^\d+$/.test(word) ? word : undefined;
            if (fd !== undefined) {
                word = undefined;
            }
            end();
            index += redirection[0].length - 1;
            const duplicated = /^(\d+|-)/.exec(command.slice(index + 1, index + 12));
            if ((redirection[0] === '>&' || redirection[0] === '<&') && duplicated) {
                index += duplicated[0].length;
            }
            else {
                tokens.push({ redirect: redirection[0], fd });
            }
            continue;
        }
        const operator = OPERATORS.find(candidate => command.startsWith(candidate, index));
        const substitution = substitutions.at(-1);
        if (operator && substitution) {
            // the end of a command substitution opened in double quotes goes back to the quoted word around it
            if (operator === substitution.closedBy && substitution.depth === 0) {
                end();
                tokens.push({ operator });
                substitutions.pop();
                word = substitution.word;
                quote = '"';
                continue;
            }
            substitution.depth += operator === '(' ? 1 : operator === ')' ? -1 : 0;
        }
        if (operator) {
            end();
            tokens.push({ operator });
            index += operator.length - 1;
        }
        else if (/\s/.test(character)) {
            end();
        }
        else {
            word = (word ?? '') + character;
        }
    }
    if (quote) {
        return tokensOf(command, false);
    }
    end();
    return tokens;
}

// the words that can start a command without being its name: the shell's keywords, and the commands that run another,
// with the options of theirs that take a value
const KEYWORDS = new Set([ '{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'case', 'esac' ]);
const PREFIXES = new Set([ 'sudo', 'command', 'builtin', 'env', 'nohup', 'exec', 'nice', 'timeout', 'time' ]);
const OPTIONS_WITH_VALUES = new Set([ '-n', '-u', '-g', '-C', '-s', '-k', '--signal', '--kill-after', '--user', '--group', '--adjustment' ]);

/**
 * A command's name, as a path's last part, as for `/bin/cat`, and its arguments, without the keywords, the prefixes,
 * their options and timeout's duration, and the variable assignments before its name
 */
function commandOf(words: readonly string[]): { name: string | undefined, args: string[] } {
    let index = 0;
    while (index < words.length) {
        const word = words[index];
        if (KEYWORDS.has(word) || /^\w+=/.test(word)) {
            index++;
        }
        else if (PREFIXES.has(word)) {
            index++;
            while (index < words.length && words[index].startsWith('-') && words[index] !== '-') {
                index += OPTIONS_WITH_VALUES.has(words[index]) ? 2 : 1;
            }
            // timeout's duration, before the command it runs
            if (word === 'timeout' && index < words.length) {
                index++;
            }
        }
        else {
            break;
        }
    }
    const name = words[index]?.replace(/^\\/, '');
    return name === undefined ? { name: undefined, args: [] } : { name: posix.basename(name), args: words.slice(index + 1) };
}

/** The directory `cd` or `pushd` is given, after its options, such as -P or -- */
function targetOf(args: readonly string[]): string | undefined {
    const rest = [ ...args ];
    while (rest.length > 0 && rest[0] !== '-' && rest[0].startsWith('-')) {
        if (rest.shift() === '--') {
            break;
        }
    }
    return rest[0];
}

const HOME = /^(~|\$HOME|\$\{HOME\})$/;
const PWD = /^(\$PWD|\$\{PWD\})(?=\/|$)/;

/**
 * A path as a command names it, resolved against `directory`, the one the command is in: as it's written when that
 * isn't known, or when it's absolute. A path under ~ or a variable, such as $HOME, is as good as absolute, since the
 * skill directories are found anywhere in it; $PWD is the directory itself. Windows' backslashes are read as slashes.
 */
function resolvedIn(directory: string | undefined, path: string): string | undefined {
    const written = path.replaceAll('\\', '/');
    if (PWD.test(written)) {
        return directory === undefined ? undefined : posix.join(directory, written.replace(PWD, '.'));
    }
    return directory === undefined || /^[/~$]/.test(written) ? posix.normalize(written) : posix.join(directory, written);
}

/** Whether `pushd` or `popd` is given a place in the directory stack, such as +1, which rotates it, or removes from it */
const placeIn = (args: readonly string[]) => args.some(arg => /^[+-]\d+$/.test(arg));

/** The directory a shell command is in, as its cd, pushd and popd change it, and its subshells keep theirs apart. */
class WorkingDirectory {

    /** Undefined when the command changed to a directory it doesn't name, such as with `cd` or `cd ~` */
    current: string | undefined;
    private previous: string | undefined;
    private readonly pushed: Array<string | undefined> = [];
    private readonly subshells: Array<string | undefined> = [];

    constructor(cwd: string | undefined) {
        this.current = cwd || undefined;
    }

    /** Runs `name`, if it's cd, pushd or popd, with its arguments, and says whether it was one of them */
    change(name: string, args: readonly string[]): boolean {
        const target = targetOf(args);
        if (name === 'cd') {
            this.moveTo(target === '-' ? this.previous : this.resolved(target));
        }
        else if (name === 'pushd') {
            this.pushed.push(this.current);
            this.moveTo(placeIn(args) ? undefined : this.resolved(target));
        }
        else if (name === 'popd') {
            // popd +1 removes a directory from the stack, and leaves the current one; popd with nothing pushed fails
            if (! placeIn(args) && this.pushed.length > 0) {
                this.moveTo(this.pushed.pop());
            }
        }
        return [ 'cd', 'pushd', 'popd' ].includes(name);
    }

    enterSubshell(): void {
        this.subshells.push(this.current);
    }

    leaveSubshell(): void {
        if (this.subshells.length > 0) {
            this.current = this.subshells.pop();
        }
    }

    private moveTo(directory: string | undefined): void {
        this.previous = this.current;
        this.current = directory;
    }

    private resolved(target: string | undefined): string | undefined {
        return target === undefined || HOME.test(target) ? undefined : resolvedIn(this.current, target) ?? undefined;
    }
}

/**
 * The skill files a shell command reads the contents of, with `cat`, `head`, `tail`, `less`, `more`, `bat` or
 * `sed -n`: every one a reading command names, or reads from its input redirection, `<`. A here-string's text, the
 * file of an output redirection, `>`, `>>` or `&>`, and a file whose name only starts with a skill file's, such as
 * `SKILL.md.bak`, aren't read.
 *
 * A path is resolved against the directory the command is in: `cwd`, the call's own, where the agent's tool gives one,
 * as each `cd`, `pushd` and `popd` before it changes it, `cd -` included. A subshell keeps its directory to itself:
 * one in parentheses, in a command substitution, in a pipeline or in the background. Listing or testing a file, with
 * `ls`, `find` or `test -f`, doesn't read it, and neither does a glob.
 */
export function skillFilesIn(command: string, skills: SkillDirectories, cwd?: string): string[] {
    const directory = new WorkingDirectory(cwd);
    const files: string[] = [];
    let words: string[] = [];
    let inputs: string[] = [];
    let redirect: { redirect: string, fd: string | undefined } | undefined;
    // whether the command is part of a pipeline, whose commands each run in a subshell, and whether it's in backticks
    let piped = false;
    let inBackticks = false;
    const read = (path: string) => {
        const resolved = resolvedIn(directory.current, path);
        return resolved === undefined ? [] : skills.filesIn(resolved).filter(file => resolved.endsWith(`/${ file }`));
    };
    const endOfCommand = (operator?: string) => {
        const { name, args } = commandOf(words);
        const inSubshell = piped || operator === '|' || operator === '|&' || operator === '&';
        if (name !== undefined && (inSubshell || ! directory.change(name, args)) && readsContents(name, args)) {
            files.push(...[ ...args, ...inputs ].flatMap(read));
        }
        words = [];
        inputs = [];
        redirect = undefined;
    };
    for (const token of tokensOf(command)) {
        if ('word' in token) {
            if (redirect === undefined) {
                words.push(token.word);
            }
            // only a command's standard input, < or 0<, is what it reads
            else if ((redirect.redirect === '<' || redirect.redirect === '<>') && (redirect.fd ?? '0') === '0') {
                inputs.push(token.word);
            }
            redirect = undefined;
        }
        else if ('redirect' in token) {
            redirect = token;
        }
        else {
            endOfCommand(token.operator);
            piped = token.operator === '|' || token.operator === '|&';
            if (token.operator === '(' || (token.operator === '`' && ! inBackticks)) {
                directory.enterSubshell();
            }
            else if (token.operator === ')' || token.operator === '`') {
                directory.leaveSubshell();
            }
            inBackticks = token.operator === '`' ? ! inBackticks : inBackticks;
        }
    }
    endOfCommand();
    return files;
}

function pathsOf(input: Record<string, unknown>): string[] {
    const paths: unknown[] = [ input.path, input.file_path, ...(Array.isArray(input.paths) ? input.paths : []) ];
    if (Array.isArray(input.operations)) {
        paths.push(...input.operations.map(operation => (operation as Record<string, unknown>)?.path));
    }
    return paths.filter((path): path is string => typeof path === 'string');
}

function skillReadsOf(call: ToolCall, tools: { read: string[], shell: string[], skill: string[] }, skills: SkillDirectories): SkillRead[] {
    if (! call.succeeded) {
        return [];
    }
    if (tools.skill.includes(call.name)) {
        const name = call.input.skill ?? call.input.name ?? call.input.command;
        return typeof name === 'string' ? [ { file: `${ name.replace(/^\//, '') }/SKILL.md`, via: 'skill-tool' } ] : [];
    }
    if (tools.read.includes(call.name)) {
        return pathsOf(call.input).flatMap(path => skills.fileIn(path) ?? []).map(file => ({ file, via: 'read' }));
    }
    if (tools.shell.includes(call.name) && typeof call.input.command === 'string') {
        return skillFilesIn(call.input.command, skills, text(call.input.cwd)).map(file => ({ file, via: 'shell' }));
    }
    return [];
}

function jsonLines(stream: string): Record<string, unknown>[] {
    return stream.split('\n').filter(line => line.trim().startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>);
}

const number = (value: unknown): number => typeof value === 'number' ? value : 0;
const text = (value: unknown): string => typeof value === 'string' ? value : '';

// ---------------------------------------------------------------------------------------------------------------------
// Kiro

// Kiro's stream-json is the Agent Client Protocol in JSONL: a runStarted with payloadSchema "acp", then sessionUpdate
// events, whose data.update is an ACP session update, then runFinished. A tool call is a tool_call, then tool_call_update
// events with the same toolCallId, each carrying the fields that changed: title, kind (read, execute, edit, search),
// rawInput and status. Loading a skill is a call whose rawInput.id is "skill::<name>".

type Update = Record<string, unknown>;

const KIRO_SKILL = /^skill::(.+)$/;

/** The SKILL.md a call loaded, from the context Kiro disclosed for it, e.g. `file:///…/.kiro/skills/<skill>/SKILL.md`. */
function disclosedSkillOf(update: Update, skills: SkillDirectories): string | undefined {
    const context = ((((update._meta ?? {}) as Update).kiro ?? {}) as Update).disclosedContext as Update | undefined;
    if (context?.type !== 'skill' || typeof context.uri !== 'string') {
        return undefined;
    }
    const path = context.uri.startsWith('file://') ? decodeURIComponent(new URL(context.uri).pathname) : context.uri;
    return skills.fileIn(path);
}

/**
 * The skill a load names in its rawInput: `{ id: 'skill::<name>' }`, as Kiro 3.3.0 wrote it in the first pilots, or
 * `{ name: '<name>' }`, as it wrote it in a later smoke run. Only a rawInput that holds nothing but the name counts,
 * so another tool's `name` isn't taken for a skill.
 */
function namedSkillOf(input: Record<string, unknown>): string | undefined {
    const skill = KIRO_SKILL.exec(text(input.id))?.[1]
        ?? (Object.keys(input).length === 1 && typeof input.name === 'string' && input.name ? input.name : undefined);
    return skill && `${ skill }/SKILL.md`;
}

/**
 * The skill files a completed call read. A skill load counts once: by the SKILL.md Kiro disclosed for the call, the
 * primary signal, or else by the skill its rawInput names.
 */
function kiroSkillReads(call: Update, disclosed: string | undefined, skills: SkillDirectories): SkillRead[] {
    const input = (call.rawInput ?? {}) as Record<string, unknown>;
    const skill = disclosed ?? namedSkillOf(input);
    if (skill) {
        return [ { file: skill, via: 'skill-tool' } ];
    }
    if (call.kind === 'read') {
        return pathsOf(input).flatMap(path => skills.fileIn(path) ?? []).map(file => ({ file, via: 'read' as const }));
    }
    if (call.kind === 'execute' && typeof input.command === 'string') {
        return skillFilesIn(input.command, skills, text(input.cwd)).map(file => ({ file, via: 'shell' as const }));
    }
    return [];
}

/** What Kiro did, from its stream-json, with its reads of the files in `skills` as its skill reads. */
export function parseKiroStream(stream: string, skills: SkillDirectories): Trace {
    const events = jsonLines(stream);
    const data = (event: Record<string, unknown>) => (event.data ?? {}) as Record<string, unknown>;
    const updates = events.filter(event => event.type === 'sessionUpdate').map(event => (data(event).update ?? {}) as Update);
    const isAcp = events.some(event => event.type === 'runStarted' && data(event).payloadSchema === 'acp');
    if (! isAcp || updates.length === 0) {
        throw new Error(`the stream doesn't look like Kiro's ACP stream-json: it needs a runStarted with payloadSchema "acp", and session updates, and it has ${ isAcp ? 'no session updates' : 'no such runStarted' } among its ${ events.length } events`);
    }

    // each call's fields, as the last update that carried them left them, in the order the calls started
    const calls = new Map<string, Update>();
    for (const update of updates.filter(update => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
        const id = text(update.toolCallId);
        calls.set(id, { ...calls.get(id), ...Object.fromEntries(Object.entries(update).filter(([ , value ]) => value !== undefined)) });
    }

    const models = updates
        .filter(update => update.sessionUpdate === 'config_option_update')
        .map(update => ((update.configOptions ?? []) as Update[]).find(option => option.id === 'model')?.currentValue)
        .filter((model): model is string => typeof model === 'string');

    const usage = updates
        .map(update => ((update._meta as Update | undefined)?.kiro ?? {}) as Update)
        .filter(meta => meta.kind === 'session_usage')
        .map(meta => ((meta.credits ?? []) as Update[])[0]?.usage)
        .filter((credits): credits is number => typeof credits === 'number');

    // the SKILL.md each call loaded, from whichever of its updates disclosed it; an approval that's only pending doesn't count
    const disclosures = new Map<string, string>();
    for (const update of updates.filter(update => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
        const skill = disclosedSkillOf(update, skills);
        if (skill) {
            disclosures.set(text(update.toolCallId), skill);
        }
    }

    const completed = [ ...calls.values() ].filter(call => call.status === 'completed');

    // the message the agent streamed in chunks after its last tool call
    const lastCall = updates.findLastIndex(update => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update');
    const reply = updates.slice(lastCall + 1)
        .filter(update => update.sessionUpdate === 'agent_message_chunk')
        .map(update => text(((update.content ?? {}) as Update).text))
        .join('')
        .trim();

    return {
        reply,
        skillReads: completed.flatMap(call => kiroSkillReads(call, disclosures.get(text(call.toolCallId)), skills)),
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        tokensReported: false,
        credits: usage.at(-1),
        premiumRequests: undefined,
        totalNanoAiu: undefined,
        autoMode: undefined,
        completedToolCalls: completed.length,
        shellCommands: completed
            .filter(call => call.kind === 'execute')
            .map(call => text(((call.rawInput ?? {}) as Record<string, unknown>).command))
            .filter(Boolean),
        models: models.length > 0 ? [ models.at(-1)! ] : [],
        // Kiro's stream names the model it answers with in a configuration update, and has no other sign of an answer
        modelAnswered: models.length > 0,
        agentVersion: '',
        costUsd: undefined,
    };
}

// ---------------------------------------------------------------------------------------------------------------------
// GitHub Copilot CLI

const COPILOT_TOOLS = {
    read: [ 'view' ],
    shell: [ 'bash', 'powershell' ],
    skill: [ 'skill' ],
};

// how Copilot's shell tools end their result, e.g. "<shellId: 2 completed with exit code 128>"
const COPILOT_EXIT_CODE = /<shellId: \d+ completed with exit code (\d+)>/;

// what Copilot's view tool answers, with success: true, when the file is too big to show, e.g. "File too large to read at once (25.1 KB). Consider ..."
const COPILOT_FILE_TOO_LARGE = /^File too large to read at once/;

/**
 * A completed call that succeeded, and, for a shell command, exited with 0. A view that only says the file is too
 * large shows the agent none of it, so it didn't succeed either. Copilot reports `success: true` for a
 * command that ran, whatever it exited with; the exit code is in `shellExecution.exitCode`, and ends the result's text.
 */
function isCopilotSuccess(complete: Record<string, unknown>, toolName: string): boolean {
    const content = text((complete.result as Record<string, unknown> | undefined)?.content);
    if (COPILOT_TOOLS.read.includes(toolName) && COPILOT_FILE_TOO_LARGE.test(content)) {
        return false;
    }
    const reported = (complete.shellExecution as Record<string, unknown> | undefined)?.exitCode;
    const exitCode = typeof reported === 'number' ? reported : Number(COPILOT_EXIT_CODE.exec(content)?.[1] ?? 0);
    return complete.success === true && exitCode === 0;
}

/**
 * What Copilot did, from its JSONL, with its reads of the files in `skills` as its skill reads. A stream without its
 * final result record ended early, which only a timeout explains: with `timedOut`, it's scored as far as it goes;
 * without, it stops the scoring.
 */
export function parseCopilotStream(stream: string, { timedOut = false, skills }: { timedOut?: boolean, skills: SkillDirectories }): Trace {
    const events = jsonLines(stream);
    const data = (event: Record<string, unknown>) => (event.data ?? {}) as Record<string, unknown>;
    if (! events.some(event => [ 'session.start', 'tool.execution_start', 'assistant.message' ].includes(text(event.type)))) {
        throw new Error(`the stream doesn't look like Copilot's JSONL: none of its ${ events.length } events is a session.start, tool.execution_start or assistant.message`);
    }
    if (! timedOut && ! events.some(event => event.type === 'result')) {
        throw new Error('the Copilot stream has no result record, so the run ended before it finished');
    }
    // a session.error, such as a model that isn't available, ends the session with a result record too
    const errors = events.filter(event => event.type === 'session.error').map(event => text(data(event).message) || 'no message');
    if (errors.length > 0) {
        throw new Error(`the Copilot session failed: ${ errors.join('; ') }`);
    }

    const start = events.find(event => event.type === 'session.start');
    const result = events.find(event => event.type === 'result');
    const toolNames = new Map(events
        .filter(event => event.type === 'tool.execution_start')
        .map(event => [ text(data(event).toolCallId), text(data(event).toolName) ]));
    const completed = new Map(events
        .filter(event => event.type === 'tool.execution_complete')
        .map(event => [ text(data(event).toolCallId), isCopilotSuccess(data(event), toolNames.get(text(data(event).toolCallId)) ?? '') ]));
    const calls: ToolCall[] = events
        .filter(event => event.type === 'tool.execution_start')
        .map(event => ({
            name: text(data(event).toolName),
            input: (data(event).arguments ?? {}) as Record<string, unknown>,
            succeeded: completed.get(text(data(event).toolCallId)) === true,
        }));
    const usage = events.filter(event => event.type === 'assistant.usage').map(data);
    // the Copilot SDK documents assistant.usage's `model` as the one that served the API call, but 1.0.114 sends no usage
    // events. session.start's selectedModel is only the one the harness asked for, which, with "auto", says nothing
    // about the one that answered
    // Copilot 1.0.114 sends none, and names the model in each model.call_start instead; usage events are the fallback
    const distinct = (names: string[]) => [ ...new Set(names.filter(Boolean)) ];
    const called = distinct(events.filter(event => event.type === 'model.call_start').map(event => text(data(event).model)));
    const models = called.length > 0 ? called : distinct(usage.map(call => text(call.model)));
    const resolved = events.find(event => event.type === 'session.auto_mode_resolved');
    const checkpoint = events.findLast(event => event.type === 'session.usage_checkpoint');
    // what the agent said after its last tool call, as for Kiro: a progress message before it isn't the final reply
    const lastCall = events.findLastIndex(event => event.type === 'tool.execution_start' || event.type === 'tool.execution_complete');
    const messages = events.slice(lastCall + 1)
        .filter(event => event.type === 'assistant.message').map(event => text(data(event).content).trim()).filter(Boolean);

    return {
        reply: messages.at(-1) ?? '',
        skillReads: calls.flatMap(call => skillReadsOf(call, COPILOT_TOOLS, skills)),
        tokens: {
            input: usage.reduce((total, call) => total + number(call.inputTokens), 0),
            cacheRead: usage.reduce((total, call) => total + number(call.cacheReadTokens), 0),
            cacheWrite: usage.reduce((total, call) => total + number(call.cacheWriteTokens), 0),
            output: usage.reduce((total, call) => total + number(call.outputTokens), 0),
        },
        tokensReported: usage.length > 0,
        credits: undefined,
        premiumRequests: typeof ((result?.usage ?? {}) as Record<string, unknown>).premiumRequests === 'number'
            ? ((result!.usage as Record<string, unknown>).premiumRequests as number) : undefined,
        completedToolCalls: calls.filter(call => call.succeeded).length,
        shellCommands: calls
            .filter(call => call.succeeded && COPILOT_TOOLS.shell.includes(call.name) && typeof call.input.command === 'string')
            .map(call => call.input.command as string),
        models,
        modelAnswered: events.some(event => [ 'assistant.usage', 'assistant.message' ].includes(text(event.type))),
        agentVersion: text(start && data(start).copilotVersion),
        totalNanoAiu: typeof (checkpoint && data(checkpoint).totalNanoAiu) === 'number' ? data(checkpoint!).totalNanoAiu as number : undefined,
        autoMode: resolved && {
            chosenModel: text(data(resolved).chosenModel),
            availableModels: Array.isArray(data(resolved).availableModels) ? (data(resolved).availableModels as unknown[]).filter((model): model is string => typeof model === 'string') : [],
        },
        // the result record reports premium requests, not a cost
        costUsd: undefined,
    };
}

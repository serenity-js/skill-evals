// What an agent's sandbox refused its shell commands, each by the line of its output that says so and the command it
// was in. A refusal in the project's tests or type check means they couldn't run, so the run's results don't show what
// the agent could do; any other, such as of a mock server the agent wrote to /tmp, is the agent's own business, and
// is only named, and saved with the run's results, for its scoring.
import { ShellCommand } from './shell-command.ts';

/** One command of a shell call: its name, its arguments, and the files its redirections name */
type Command = { name: string, args: readonly string[], targets: readonly string[] };

/** The project's type checker and test runner, as its scripts and the harness's checks run them */
const CHECKERS = new Set([ 'tsc', 'mocha' ]);

/** The scripts that run the project's tests or type check, such as `test`, `test:unit` or `typecheck` */
const CHECK_SCRIPT = /^(?:test(?::.*)?|type-?check(?::.*)?|check-?types|tsc)$/;

/** The options of the package managers and runners that take a value, which isn't a command or a script */
const OPTIONS_WITH_VALUES = new Set([ '--prefix', '-w', '--workspace', '--loglevel', '-C', '--dir', '--filter', '-F', '--cwd', '-p', '--package', '--registry', '--userconfig' ]);

/** The arguments that aren't options, nor an option's value */
function operands(args: readonly string[]): string[] {
    const found: string[] = [];
    for (let index = 0; index < args.length; index++) {
        if (OPTIONS_WITH_VALUES.has(args[index])) {
            index++;
        }
        else if (! args[index].startsWith('-')) {
            found.push(args[index]);
        }
    }
    return found;
}

/** A command, by the name of its executable, a path's last part, and its arguments */
const commandOf = (name: string, args: readonly string[]): Command => ({ name: name.split('/').at(-1)!, args, targets: [] });

/**
 * The ways a command can run the project's tests or type check, each by the commands it's run as, and whether it runs
 * them with its arguments, which may name another command, run in its turn
 */
const RUNNERS: ReadonlyArray<{ names: ReadonlySet<string>, runsChecks(args: readonly string[]): boolean }> = [
    // tsc and mocha themselves
    { names: CHECKERS, runsChecks: () => true },
    // a command run with variables set, as the project's test script runs mocha
    { names: new Set([ 'cross-env' ]), runsChecks: args => {
        const [ name, ...rest ] = args.filter(arg => ! /^\w+=/.test(arg));
        return name !== undefined && runsChecks(commandOf(name, rest));
    } },
    // a package's command, as npx tsc runs it
    { names: new Set([ 'npx', 'pnpx', 'bunx' ]), runsChecks: args => {
        const [ name ] = operands(args);
        return name !== undefined && runsChecks(commandOf(name, args.slice(args.indexOf(name) + 1)));
    } },
    // a script node runs, as node node_modules/.bin/mocha does
    { names: new Set([ 'node' ]), runsChecks: args => CHECKERS.has(operands(args)[0]?.split('/').at(-1) ?? '') },
    // a shell's command, as sh -c "npm test" runs it
    { names: new Set([ 'sh', 'bash', 'zsh' ]), runsChecks: args => {
        const script = args[args.indexOf('-c') + 1];
        return args.includes('-c') && script !== undefined && ShellCommand.parse(script).commands().some(runsChecks);
    } },
    // a package manager's test script, or another that tests or type checks, or its run of a package's command
    { names: new Set([ 'npm', 'pnpm', 'yarn', 'bun' ]), runsChecks: args => {
        const [ first, second ] = operands(args);
        return [ 'test', 't', 'tst' ].includes(first ?? '')
            || ([ 'run', 'run-script' ].includes(first ?? '') && CHECK_SCRIPT.test(second ?? ''))
            || ([ 'exec', 'dlx', 'x' ].includes(first ?? '') && second !== undefined && runsChecks(commandOf(second, [])))
            || CHECKERS.has(first ?? '');
    } },
];

/** Whether a command runs the project's tests or type check */
function runsChecks(command: Command): boolean {
    return RUNNERS.some(runner => runner.names.has(command.name) && runner.runsChecks(command.args));
}

/** The commands of a shell call, and those a shell runs with -c in it */
function commandsOf(text: string): Command[] {
    return ShellCommand.parse(text).commands().flatMap(command => {
        const script = command.args[command.args.indexOf('-c') + 1];
        return [ 'sh', 'bash', 'zsh' ].includes(command.name) && command.args.includes('-c') && script !== undefined
            ? [ command, ...commandsOf(script) ]
            : [ command ];
    });
}

/** The absolute paths a line of output names */
const pathsIn = (line: string) => line.match(/\/[^\s'"`:,)]+/g) ?? [];

/** Whether a command names one of `paths`, in its arguments or the files of its redirections */
const names = (command: Command, paths: readonly string[]) => [ ...command.args, ...command.targets ].some(word => paths.some(path => word.includes(path)));

/** A line of a shell command's output that says the agent's sandbox refused it something, with the command */
export class SandboxDenial {

    /**
     * The refusal `line` said, in the shell call `command`. It kept the project's tests or type check from running
     * when the call runs them, unless another of its commands names what was refused and they don't, such as the
     * file a redirection wrote to /tmp before the tests ran. A call whose command isn't known is taken to run them
     */
    static of(command: string, line: string): SandboxDenial {
        const commands = commandsOf(command);
        const checks = commands.filter(runsChecks);
        const paths = pathsIn(line);
        const elsewhere = paths.length > 0 && commands.some(other => ! checks.includes(other) && names(other, paths)) && ! checks.some(check => names(check, paths));
        return new SandboxDenial(command, line, commands.length === 0 || (checks.length > 0 && ! elsewhere));
    }

    /** The shell command, as the agent ran it */
    readonly command: string;
    /** What its output said, as the harness can say it */
    readonly line: string;
    private readonly checks: boolean;

    private constructor(command: string, line: string, checks: boolean) {
        this.command = command;
        this.line = line;
        this.checks = checks;
    }

    /**
     * Whether it kept the project's tests or type check from running: it was refused in a shell call that runs them,
     * with a package manager's test script, or another that tests or type checks, tsc or mocha, as themselves, or run
     * by npx, cross-env, node, a shell's -c or a package manager, and not in another command of the call
     */
    keepsChecksFromRunning(): boolean {
        return this.checks;
    }

    toString(): string {
        return this.line;
    }

    toJSON(): { command: string, line: string, keepsChecksFromRunning: boolean } {
        return { command: this.command, line: this.line, keepsChecksFromRunning: this.checks };
    }
}

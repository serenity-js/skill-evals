// What an agent's sandbox refused its shell commands, each by the line of its output that says so and the command it
// was in. A refusal in the project's tests or type check means they couldn't run, so the run's results don't show what
// the agent could do; any other, such as of a mock server the agent wrote to /tmp, is the agent's own business, and
// is only named, and saved with the run's results, for its scoring.
import { ShellCommand } from './shell-command.ts';

/** The package managers whose `test` script runs the project's tests, and which can run a package's own command */
const PACKAGE_MANAGERS = new Set([ 'npm', 'pnpm', 'yarn', 'bun' ]);

/** The commands that run a package's command, such as `npx tsc` */
const PACKAGE_RUNNERS = new Set([ 'npx', 'pnpx', 'bunx' ]);

/** The project's type checker and test runner, as its scripts and the harness's checks run them */
const CHECKS = new Set([ 'tsc', 'mocha' ]);

/** The first of `args` that isn't an option, with the rest after it */
const operands = (args: readonly string[]) => args.filter(arg => ! arg.startsWith('-'));

/** Whether a command, by its name and arguments, runs the project's tests or type check */
function runsChecks(name: string, args: readonly string[]): boolean {
    const base = (word: string | undefined) => word?.split('/').at(-1);
    if (CHECKS.has(name)) {
        return true;
    }
    if (name === 'cross-env') {
        const [ command, ...rest ] = args.filter(arg => ! /^\w+=/.test(arg));
        return command !== undefined && runsChecks(base(command)!, rest);
    }
    if (PACKAGE_RUNNERS.has(name)) {
        return CHECKS.has(base(operands(args)[0]) ?? '');
    }
    if (PACKAGE_MANAGERS.has(name)) {
        const [ first, second ] = operands(args);
        return [ 'test', 't', 'tst' ].includes(first ?? '')
            || ([ 'run', 'run-script', 'exec', 'dlx', 'x' ].includes(first ?? '') && (second === 'test' || CHECKS.has(base(second) ?? '')))
            || (name === 'yarn' && CHECKS.has(first ?? ''));
    }
    return false;
}

/** A line of a shell command's output that says the agent's sandbox refused it something, with the command */
export class SandboxDenial {

    static of(command: string, line: string): SandboxDenial {
        return new SandboxDenial(command, line, ShellCommand.parse(command).commands().some(({ name, args }) => runsChecks(name, args)));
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
     * Whether it kept the project's tests or type check from running: it was refused in a command that runs them, with
     * npm test, or another package manager's, tsc or mocha, as itself or with npx, cross-env or a package manager's run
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

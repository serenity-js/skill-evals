// pnpm run eval:skill-layouts validate <specs>
// pnpm run eval:skill-layouts check-references <specs> --serenity-js <clone> --out <dir> [--template <dir>] [--work <dir>] [--unsandboxed]
//
// Checks a specs directory, and the reference solutions of its cases. Each command is a module of its own, in
// commands/, as yargs composes them.
import yargs, { type Argv } from 'yargs';

import { checkReferences, type CheckReferencesArguments, checkReferencesCommand } from './commands/check-references.ts';
import { UsageError } from './commands/usage.ts';
import { type ValidateArguments, validateCommand, validateSpecs } from './commands/validate.ts';

/** What each command does, given its arguments */
export interface Commands {
    validate: (args: ValidateArguments) => Promise<void>;
    checkReferences: (args: CheckReferencesArguments) => Promise<void>;
}

// the flags the commands were, and the option the specs directory was, before they were yargs commands
const RENAMED: ReadonlyArray<[ RegExp, string ]> = [
    [ /^--validate(=|$)/, '--validate is the validate command now: eval:skill-layouts validate <specs>' ],
    [ /^--check-references(=|$)/, '--check-references is the check-references command now: eval:skill-layouts check-references <specs>' ],
    [ /^--specs(=|$)/, '--specs is no option: the specs directory follows the command, as in validate <specs>' ],
];

/** The command line, `argv`, with its directories resolved against `cwd`, which calls the command it names */
export function commandLine(argv: string[], cwd: string, commands: Commands): Argv {
    // pnpm run passes a -- on, which would make yargs take the command for an argument
    const args = argv[0] === '--' ? argv.slice(1) : argv;
    // yargs would say only that there's no command, or check another directory than the one given
    const options = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
    const renamed = RENAMED.find(([ flag ]) => options.some(argument => flag.test(argument)));
    if (renamed) {
        throw new UsageError(renamed[1]);
    }
    return yargs(args)
        .scriptName('eval:skill-layouts')
        // an option is only ever its own name, and once: no --no-<option>, no camel case, and anything after a -- kept, to be refused
        .parserConfiguration({ 'duplicate-arguments-array': false, 'boolean-negation': false, 'camel-case-expansion': false, 'populate--': true })
        .command(validateCommand(cwd, commands.validate))
        .command(checkReferencesCommand(cwd, commands.checkReferences))
        .demandCommand(1, 1, 'Name a command: validate or check-references')
        .check(parsed => {
            const rest = (parsed['--'] as unknown[] | undefined) ?? [];
            if (rest.length > 0) {
                throw new Error(`Unknown argument: ${ rest.join(' ') }`);
            }
            return true;
        }, true)
        .strict()
        .version(false)
        .help()
        .exitProcess(false)
        .fail((message: string | null, error: Error | undefined) => {
            // yargs says what's wrong with the command line in `message`. For an error a command's handler throws, it
            // calls this with the error, and rethrows that error itself, whatever this throws
            throw message ? new UsageError(message) : error;
        });
}

if (import.meta.main) {
    let cli: Argv | undefined;
    try {
        cli = commandLine(process.argv.slice(2), process.cwd(), {
            validate: async ({ specs }) => validateSpecs(specs),
            checkReferences: args => checkReferences(args),
        });
        await cli.parseAsync();
    }
    catch (error) {
        // a renamed flag is refused before there's a command line to show the help of
        if (error instanceof UsageError && cli) {
            console.error(await cli.getHelp());
            console.error('');
        }
        console.error(`eval:skill-layouts: ${ (error as Error).message }`);
        process.exitCode = 1;
    }
}

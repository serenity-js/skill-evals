// The harness's configuration, config.json: each agent's model, the local API server's port and the timeouts. And the
// harness's own directory, where config.json and the local API server are.
import { join } from 'node:path';

import { type Agent, AGENTS } from './agents/index.ts';
import { expecting, fields, read } from './records.ts';

/** The harness's own directory, skill-layouts/ */
export const evalRoot = import.meta.dirname.replace(/[/\\]src$/, '');

export interface Config {
    models: Record<Agent, string>;
    /** The port of the local API server, on 127.0.0.1, the same for every run, so their prompts and URLs are */
    apiServer: { port: number };
    runTimeoutMinutes: number;
    testTimeoutMinutes: number;
}

const aString = expecting('a string', value => typeof value === 'string');
const minutes = expecting('a number of minutes, more than 0', value => typeof value === 'number' && value > 0);
const aPort = expecting('a port, 1 to 65535', value => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65_535);

const CONFIG = fields({
    models: fields(Object.fromEntries(AGENTS.map(agent => [ agent, aString ]))),
    apiServer: fields({ port: aPort }),
    runTimeoutMinutes: minutes,
    testTimeoutMinutes: minutes,
});

/** The harness's config.json, read and checked field by field */
export function loadConfig(root: string = evalRoot): Config {
    return read<Config>(join(root, 'config.json'), CONFIG);
}

import { describe, expect, it } from 'vitest';

import { SandboxDenial } from '../src/sandbox-denials.ts';

describe('a refusal of the sandbox', () => {

    const npm = 'npm error Cannot read package config /Users/user/.nvm/versions/node/v24.22.2/lib/node_modules/npm/package.json: operation not permitted';

    it.each([
        'npm test',
        'npm t',
        'npm run test',
        'npm run-script test -- --grep visitor',
        'pnpm test',
        'yarn test',
        'npx tsc --noEmit',
        'npx -y tsc',
        'tsc --noEmit',
        'npx mocha spec/greeter.spec.ts',
        'cross-env GREETINGS_API=http://127.0.0.1:4170/v4/ mocha',
        './node_modules/.bin/mocha',
        'cd /work/runs/c967713b && npm test 2>&1 | tail -20',
        'npm install && npx tsc --noEmit',
    ])('keeps the project\'s tests or type check from running when the command %s is refused', command => {
        expect(SandboxDenial.of(command, npm).keepsChecksFromRunning()).toBe(true);
    });

    it.each([
        "cat > /tmp/mock.js <<'EOF'\nrequire('http').createServer().listen(4999)\nEOF\nnode /tmp/mock.js",
        'git status --short',
        'npm install',
        'npm run lint',
        'ls ~/.npm',
        'echo npm test',
    ])("doesn't keep the project's tests or type check from running when the command %s is refused", command => {
        expect(SandboxDenial.of(command, 'zsh:1: operation not permitted: /tmp/mock.js').keepsChecksFromRunning()).toBe(false);
    });

    it('is said by its line, and saved with its command, and whether it kept the checks from running', () => {
        const denial = SandboxDenial.of('npm test', npm);

        expect(denial.toString()).toBe(npm);
        expect(JSON.parse(JSON.stringify(denial))).toEqual({ command: 'npm test', line: npm, keepsChecksFromRunning: true });
    });
});

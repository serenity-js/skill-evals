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
        'pnpm --filter greeter test',
        'npm --prefix app test',
        'npm -w greeter test',
        'npx -p typescript tsc',
        'npx cross-env GREETINGS_API=http://127.0.0.1:4170/v4/ mocha',
        'bash -c "npm test"',
        "sh -c 'npx tsc --noEmit'",
        'node node_modules/.bin/mocha',
        'npm run test:unit',
        'npm run typecheck',
        'pnpm tsc',
        'bun test',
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
        'npm -w test install',
        'pnpm --filter test build',
        'npx tsx src/index.ts',
        'git commit -m "npm test"',
    ])("doesn't keep the project's tests or type check from running when the command %s is refused", command => {
        expect(SandboxDenial.of(command, 'zsh:1: operation not permitted: /tmp/mock.js').keepsChecksFromRunning()).toBe(false);
    });

    it("isn't the tests' when another command in the same shell call names what was refused, and the tests don't", () => {
        const mockAndTest = "cat > /tmp/mock.js <<'EOF'\nrequire('http').createServer().listen(4999)\nEOF\nnpm test 2>&1 | tail -20";

        expect(SandboxDenial.of(mockAndTest, 'zsh:1: operation not permitted: /tmp/mock.js').keepsChecksFromRunning()).toBe(false);
        expect(SandboxDenial.of('echo hi > /tmp/x && npm test', 'zsh:1: operation not permitted: /tmp/x').keepsChecksFromRunning()).toBe(false);
        expect(SandboxDenial.of(mockAndTest, npm).keepsChecksFromRunning()).toBe(true);
        expect(SandboxDenial.of(mockAndTest, 'Error: spawn EPERM').keepsChecksFromRunning()).toBe(true);
        expect(SandboxDenial.of('npm test --reporter-option output=/tmp/x.json; cat /tmp/x.json', "Error: EPERM: operation not permitted, open '/tmp/x.json'").keepsChecksFromRunning()).toBe(true);
    });

    it("is the tests' when its command isn't known, so that a refusal in them isn't missed", () => {
        expect(SandboxDenial.of('', npm).keepsChecksFromRunning()).toBe(true);
    });

    it('is said by its line, and saved with its command, and whether it kept the checks from running', () => {
        const denial = SandboxDenial.of('npm test', npm);

        expect(denial.toString()).toBe(npm);
        expect(JSON.parse(JSON.stringify(denial))).toEqual({ command: 'npm test', line: npm, keepsChecksFromRunning: true });
    });
});

// The rules of serenity-js/serenity-js's eslint.config.mjs that apply to this repository: its TypeScript, formatting,
// import and unicorn rules, and its check that the guidance's relative links resolve. None of them needs type
// information, so the parser runs without a TypeScript project.
import markdown from '@eslint/markdown';
import stylisticPlugin from '@stylistic/eslint-plugin';
import { defineConfig } from 'eslint/config';
import eslintPluginMarkdownLinks from 'eslint-plugin-markdown-links';
import eslintPluginSimpleImportSort from 'eslint-plugin-simple-import-sort';
import eslintPluginUnicorn from 'eslint-plugin-unicorn';
import eslintPluginUnusedImports from 'eslint-plugin-unused-imports';
import tseslint from 'typescript-eslint';

export default defineConfig(
    {
        ignores: [
            '**/node_modules/**',
            '**/*.d.ts',
            // the projects runs work in, and what they're compared with: the agents' code, and the templates', as they wrote it
            '*/fixtures/**',
            '*/spec/fixtures/**',
            '*/layouts/**',
        ],
    },

    {
        linterOptions: {
            reportUnusedDisableDirectives: 'error',
            reportUnusedInlineConfigs: 'error',
        },
    },

    {
        files: [ '**/*.{ts,mjs}' ],
        languageOptions: {
            parser: tseslint.parser,
        },
        plugins: {
            '@typescript-eslint': tseslint.plugin,
            '@stylistic': stylisticPlugin,
            'simple-import-sort': eslintPluginSimpleImportSort,
            'unused-imports': eslintPluginUnusedImports,
            'unicorn': eslintPluginUnicorn,
        },
        rules: {
            'no-unused-vars': 'off', // Handled by @typescript-eslint/no-unused-vars

            // Import sorting
            'simple-import-sort/imports': 'error',
            'simple-import-sort/exports': 'error',
            'sort-imports': 'off',

            // Unused imports
            'unused-imports/no-unused-imports': 'error',

            // Formatting
            'no-multiple-empty-lines': [ 'error', { max: 1 } ],
            '@stylistic/indent': [ 'error', 4, {
                MemberExpression: 'off',
                SwitchCase: 1,
            } ],
            // not in serenity-js's: simple-import-sort keeps the spacing of the names it moves, so a name moved after one
            // that ended the list loses the space after its comma
            '@stylistic/comma-spacing': 'error',
            '@stylistic/quotes': [ 'error', 'single', {
                allowTemplateLiterals: 'always',
                avoidEscape: true,
            } ],

            // TypeScript
            '@typescript-eslint/no-unused-vars': [ 'error', {
                args: 'none',
                vars: 'all',
                varsIgnorePattern: '^.*_$',
                // a property left out of an object with rest destructuring, as in { fixtures: _none, ...withoutFixtures }
                ignoreRestSiblings: true,
            } ],
            '@typescript-eslint/consistent-type-imports': 'error',

            // Unicorn
            'unicorn/switch-case-braces': [ 'error', 'avoid' ],
            'unicorn/filename-case': [ 'error', {
                cases: {
                    kebabCase: true,
                    pascalCase: true,
                    camelCase: true,
                },
            } ],
            'unicorn/import-style': [ 'error', {
                extendDefaultStyles: false,
                styles: {
                    path: { named: true, default: true, namespace: true },
                    util: { named: true, default: true, namespace: true },
                },
            } ],
        },
    },

    // Guidance and documentation: every relative link resolves, including links to headings
    {
        files: [ '*.md', 'skill-layouts/*.md' ],
        plugins: {
            markdown,
            'markdown-links': eslintPluginMarkdownLinks,
        },
        language: 'markdown/gfm',
        rules: {
            'markdown/no-missing-link-fragments': 'error',
            'markdown-links/no-missing-path': 'error',
        },
    },
);

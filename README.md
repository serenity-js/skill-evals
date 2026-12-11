# skill-evals

Evaluations of the agent skills that [Serenity/JS](https://serenity-js.org) packages ship:
harnesses that give coding agents real requests, in real projects, with the skills installed, and score what the
agents do with them.

| Evaluation | What it answers |
|---|---|
| [`skill-evaluator/`](skill-evaluator/README.md) | What coding agents do with the skills Serenity/JS packages ship, from a specs directory's cases and rules |

## Getting started

You need Node.js 24 and pnpm. From the repository's root:

```bash
pnpm install
npx tsc --noEmit
npx vitest run
```

Each evaluation's README says what else it needs, and how to run it, such as `pnpm run eval:skill-layouts`.

[`AGENTS.md`](AGENTS.md) says how a change is made and checked, and how the code is designed.

## License

[Apache 2.0](LICENSE)

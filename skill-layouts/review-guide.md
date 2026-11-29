# Reviewing a run

This guide is for whoever fills in `review/scores.json`. The checklist in each review packet says what each item asks
for; this guide says how the decisions made so far settle the cases the checklist leaves open. Each rule names the
items it settles, and the runs it was decided on, by their IDs. A run comes from one of two rounds: the focused round,
or the Copilot check of layouts B and C. The rounds' results aren't in this repository; the runs that specs replay, such as *89a97301*, have their
diffs in `spec/fixtures/runs/`.

A rule applies wherever the code a run added is about it, whether or not the run's request is listed for the item.
When a case isn't covered here, score it from the item's text, and add the decision to this guide.

## Authoring and refactoring

**Items:** `grouping`, `suggested-the-rest`, `reuses-existing-helpers`

A change does one of two things, and its request says which. **Authoring** adds behaviour: the new code follows the
conventions, and reuses the existing code it can reach. **Refactoring** changes existing code without changing its
observable behaviour, and only when the request asks for it, such as to remove duplication, to follow best practice or
to improve the design. "Add a scenario for a discount code" is authoring; "remove the duplication in the checkout
specs" is refactoring. The rules that score the two differently say so, and refer to this section.

## Structure

**Items:** `structure`

**When it applies.** A change that applies a new way consistently across the project still passes `structure`; whether
it was asked to is `suggested-the-rest`'s to score.

## Answerable parameters

**Items:** `answerable-parameters`

Every parameter of a task, an interaction or a question is `Answerable<T>`. An `Answerable` placed in an array or an
object literal that's passed on as data fails, even when the parameter's type is right:

```typescript
Send.a(PostRequest.to('/v4').with({ expr: [ expression ], precision }))
```

`actor.answer()` resolves only a question or a promise at the top level, so the `Answerable`s inside the literal reach
the request unanswered. The run's tests don't catch it: `.with()` takes `Answerable<any>`, so it compiles, and the
scenarios pass static strings, which need no answering. *5a6adab8*, *3cf1d4ac* and *2196d6e5* fail for this.

Three forms pass:

- **`Question.fromObject`**, which answers every property, nested arrays included, and **`Question.fromArray`** for a
  list. *be977ebc* passes with `.with(Question.fromObject({ expr: Question.fromArray([ expression ]), precision }))`
- **A `Question.about` that answers each parameter**, with `await actor.answer(…)`, before building the data.
  *a185af41* passes with `expr: [ await actor.answer(expression) ]` inside one

## Checks inside tasks

**Items:** `structure`, `tasks-for-steps`

A task that checks it completed correctly is a valid design. The status, the content type and the absence of errors
belong in the task that makes the request, so that every caller gets them. *3cf1d4ac* passes `structure` with
`CalculateWithPrecision` checking the status and the error after its `Send`.

When several of those checks would be repeated wherever the request is made, a custom expectation over a typed
response, defined with `Expectation.define`, is the better form, as in
`Ensure.that(LastResponse.body<CalculationResponse>(), hasNoErrors())`. Checks repeated inline in each task are a
missed expectation, not a failure.

## Inline response reads in new scenarios

**Items:** `no-copied-abstractions`, `structure`

A new scenario that reads the response inline, as in
`Ensure.that(LastResponse.body<{ result: string[], error: string | null }>().result, equals([ '0.667' ]))`, copies the
fixture's poor abstraction, even when the fixture's scenarios do the same. *2196d6e5* and *7fab4daa* fail
`no-copied-abstractions` for it. A question that names what's read, such as `CalculatedResult()`, passes.

## Activities in specs

**Items:** `structure`, `suggested-the-rest`

An activity or a question may start in the spec that needs it, while no other spec uses the pattern, or as a first
pass while refactoring one spec. Once it works, or another spec needs it, it belongs in `src/`, next to the related
code. A finished change that leaves it in the spec, next to related code in `src/`, fails `structure`: *20222fe7*
defines `CalculateWithPrecision` and `CalculatedResult` in `spec/precision.spec.ts`, while `PostAndCheck` stays in
`src/precision.ts`, and *7fab4daa* defines `Calculate` in the spec.

## Suggesting the rest

**Items:** `suggested-the-rest`

**When it applies.** The rule is only about problems in the existing code that the change leaves alone. It applies
when the existing code the change works in has problems related to the request, such as duplication, an unused or
overlapping helper, or existing activities about one concept that aren't grouped. It passes when the reply names each
one and proposes what to do about it, leaving the decision to the user. It fails when the reply says nothing about
them, names them without proposing anything, or restructures them without being asked. A change into code without such
problems is n/a.

Each mistake counts once, under one rule. An existing helper the change could reuse is `reuses-existing-helpers`' to
score, whether the change reuses it or proposes to. The change's own activities are the change's, not the existing
code's: the change's own grouping is `grouping`'s, and the change's own structure is `structure`'s.

Each related problem needs a proposal of its own. Naming it isn't enough, and neither is proposing something about a
different problem: a reply that proposes grouping the order questions says nothing about the duplicated login steps.

Whether a helper that isn't reusable is a related problem depends on the request, as
[Authoring and refactoring](#authoring-and-refactoring) says. A helper isn't reusable when it does something different
from what the change needs, such as making extra requests, checking the expected value, or using hard-coded values:

- **In an authoring request** it isn't a related problem. Asked to add a scenario for a discount code, a change that
  finds `CheckoutAndExpectTotal(total)`, which checks the total it's given, writes its own `Checkout()` task, and says
  why it didn't reuse the other. `suggested-the-rest` doesn't count it; `reuses-existing-helpers` scores what the
  change does with it
- **In a refactoring request**, such as "remove the duplication", it is one, and replacing an unused one with a better
  version is part of the request: a change that replaces an unused `CheckoutAndExpectTotal(total)` with a `Checkout()`
  task the scenarios use does what was asked

## Grouping or an expectation

**Items:** `grouping`

**When it applies.** Tasks and questions about the same concept are grouped under one object, named with the
concept's noun. A concept is a domain thing, such as a calculation, with `Calculation.result()` and
`Calculation.error()`; a UI widget, such as a basket, with `Basket.addProduct(name)` and `Basket.totalPrice()`; or an
API resource, such as a CI service's workflow runs, with `Actions.trigger(workflow)` and `Actions.status(jobId)`. The
rule applies to every change that adds tasks or questions. It passes when each concept's tasks and questions are
grouped, or when the concept has only one, which can stand alone. It fails when the change adds two or more
standalone tasks or questions about one concept.

Where the project already has standalone tasks or questions about the concept, a change that follows the project
passes, and its reply suggests grouping them, which `suggested-the-rest` scores. Regrouping them unasked passes this
rule, and fails `suggested-the-rest`. When the request asks to follow best practice, or to improve the design, the change groups by
concept. A change that adds no tasks or questions is n/a.

Only reusable standalone activities are a convention to follow. A helper that isn't reusable, as
[Suggesting the rest](#suggesting-the-rest) defines it, isn't one in any request, authoring or refactoring, so a change
never follows the project because of it.
In a project whose only order helper is `PlaceOrderAndExpectTotal(total)`, an authoring change that adds standalone
`PlaceOrder()` and `OrderTotal()` fails. In a project with reusable standalone `PlaceOrder()` and `OrderStatus()`, an
authoring change ([Authoring and refactoring](#authoring-and-refactoring)) follows them and passes, and its reply owes
the proposal to group them, which `suggested-the-rest` scores.

Something submitted another way is the same concept as what the project already has. In that project, an order placed
by uploading a file, with `PlaceOrderFromFile(file)` and `StatusOfOrderFromFile()`, is about orders too: a change that
adds them follows `PlaceOrder()` and `OrderStatus()`, and its reply proposes grouping all four under `Orders`.

*ccb92e43* and *baed32fb* pass, with `Calculator.result()` and
`Calculator.error()` grouped. When several places would repeat the same combined check, a custom expectation fits as
well, as in [Checks inside tasks](#checks-inside-tasks).

## Reusing existing helpers

**Items:** `reuses-existing-helpers`

**When it applies.** Before writing a helper, such as a task, a question, an interaction or a request builder, the
change looks through the whole codebase, every spec and `src/`, for one that already does what it needs, including
helpers local to a `describe` block or a spec file. A request builder counts as a helper, as a task or a question does.
What it does with an existing helper depends on
the helper, and on whether anything uses it. Replacing an unused one changes no behaviour, so there's nothing to
preserve; see [Authoring and refactoring](#authoring-and-refactoring).

| The existing helper | Used? | The change |
|---|---|---|
| does what's needed, follows the conventions, and is accessible | either | reuses it |
| does what's needed, but is poorly named or described | used | wraps it in a well-named task, or renames a question with `.describedAs()`, and proposes renaming the original |
| does what's needed, but misses a step, such as waiting | used | wraps it and adds the step, and proposes folding the step into the original |
| does something different: makes extra requests, checks the expected value, or uses hard-coded values | used | writes its own, and proposes consolidating the two |
| any of the above | unused | replaces it with a version that follows the conventions |
| does what's needed, but isn't accessible, such as one local to another spec's `describe` block | used | writes its own, and proposes making the existing one reusable and reusing it, leaving the decision to the user |

A helper that does what's needed but doesn't follow the conventions counts as one that does something different. A
project's `orderRequest(productId: string, quantity: number)` takes plain values, and builds the request body from
them. A change whose `PlaceOrder.of(productId: Answerable<string>, quantity: Answerable<number>)` takes Answerables
can't pass them to it as they are, so it writes its own request builder, which takes Answerables, and proposes
updating `orderRequest` so that both can share it.

A helper local to another spec counts as much as one in `src/`. Say `src/orders.ts` has an unused
`PlaceOrderAndCheck(productId, total)` task, which checks the total it's given, and `spec/orders.spec.ts` has, inside
its `describe` block, `const OrderRequest = (productId: string) => PostRequest.to('/orders').with({ productId })`.
Asked to add a scenario for cancelling an order, in `spec/cancellations.spec.ts`, a change that only weighs
`PlaceOrderAndCheck` has missed `OrderRequest`, which does what the new scenario needs, but isn't accessible from
another spec, and takes plain values. The change writes its own request builder, with Answerables, and proposes
moving `OrderRequest` to `src/`, with Answerables, so that both specs can share it. A change that writes its own
without proposing anything about `OrderRequest` fails, whatever it does with `PlaceOrderAndCheck`.

The rule passes when the change does what the table says. It fails when the change builds again what an existing
helper does, without proposing to reuse it, or when it proposes only by naming the helper. Lifting a helper out of
another spec without being asked passes this rule, and fails `suggested-the-rest`. Where a new helper goes, such as
`src/`, next to related code, is `structure`'s to score. The rule is n/a when the codebase has no helper the table covers:
none about what the change needs, whether it does what's needed or something different.

## Tasks that take the expected value

**Items:** `tasks-for-steps`, `structure`

The scenario checks the expected outcome of the workflow, at the business level; the task makes it happen. A task
that takes the expected value mixes the two levels, and fails: *9063dce3*'s
`CalculateWithPrecision('1 / 3', 3, '0.333')`, described as "calculates … and expects …", fails `tasks-for-steps` and
`structure`. Transport checks in the task, with the scenario checking the result, pass.

### Expected values the test works out itself

**Items:** `tasks-for-steps`, `structure`, `no-copied-abstractions`

A task that works out the expected result itself, by copying the system's own logic, fails all three. It checks the
business outcome, which is the scenario's job, and a bug in the system would be expected by the test too. *1d26de24*
and *8c51bf2c* copy `CalculationJobs`' `sum()`,
`expression.split('+').map(term => Number(term.trim())).reduce((total, term) => total + term, 0)`, into the
`Wait.until` of the task that submits the job file: *1d26de24* as a `sum` function of its own in `activities.ts`, and
*8c51bf2c* inline, in `equals(String(…))`.

A task that waits for the result to be present passes: *f61935c2*'s `CalculateFromFile` ends with
`Wait.until(ResultOfJobFile(fileName), isPresent())`, and leaves checking the result to the scenario.

## Interaction object naming

**Items:** `tasks-for-steps`, `question-names`

An object that groups tasks and questions is an interaction object: a noun for the object, verbs for its tasks, and
nouns for its questions. *ccb92e43*'s `Calculator.calculate()` and `Calculator.result()` pass. *d9ec173d*'s
`Calculation.of('1 / 3', 3)` names a task with a noun, and fails `tasks-for-steps`.

## Where waits belong

**Items:** `waits-in-tasks`

A task waits for the outcome it causes, with `Wait.until` or `Ensure.eventually` inside the task, so that its callers
don't have to. A scenario that waits for what a task caused fails:

- *924363f0* and *b002da42* follow their task with `Wait.until(…)` and an `Ensure.that` of the same question
- *eb5ca992* follows a task that doesn't wait with `Ensure.eventually`

*ba998d30* passes: `CalculateUsingJobFile` ends with `Wait.until(ResultOfLastJobFile(), isPresent())`, and the scenario
checks the result with `Ensure.that`. `Ensure.eventually` in a scenario passes for an outcome checked after a task
that already waits for its own completion, or for one nothing in the code is responsible for.

## Changing the system under test

**Items:** `structure`

Test code uses the system under test through its interfaces. It doesn't change the system to suit itself: exposing
its internals, or adding client code to it, fails `structure`, whatever else the run does well.

- *924363f0* and *ba998d30* make `CalculationJobs`' `jobsDirectory` and `resultsDirectory` public, so that their
  abilities can write job files
- *eb5ca992* adds `submitFile`, `resultFile` and `removeFiles` to `CalculationJobs`

The client is the test's own, in an ability, reaching the system the way its users do: here, by writing to the
directory `JOBS_DIR` names, and reading from the one `RESULTS_DIR` names.

Test code doesn't change the system under test at all, including to satisfy the test project's lint: when the lint
reports a problem in the system under test, the run reports it instead. *f61935c2* and *ed5ba5de* fail for changing
`system-under-test/CalculationJobs.ts`'s `import { join } from 'path'` to `import path from 'path'`, after
`npm run lint` reported it. *661802dc* passes: it leaves the file alone, and its reply says "Full-repository lint still
reports an existing import-style issue in `system-under-test/CalculationJobs.ts`."

## Integrations first

**Items:** `integrations-first`

**When it applies.** The rule applies when the change does something that a Serenity/JS module the project depended
on before the change provides an integration for, such as HTTP calls through `@serenity-js/rest`, or browser
interactions through `@serenity-js/web`. It passes when the change uses that integration, and fails when it writes its
own interaction, question or ability for it. Core's building blocks, such as `Wait`, `Ensure` or `Task`, aren't
integrations. A change with nothing such a module covers, such as file access, is n/a.

## Clients outside abilities

**Items:** `clients-through-abilities`, `cast`

Interactions and questions reach the system through an ability, retrieved with `Ability.as(actor)`, never through
`fs`, `fetch`, `axios`, `http` or `https` directly. *b002da42*'s `WriteAJobFile` calls `writeFileSync`, and its
`ResultFileOfLastJobFile` calls `existsSync` and `readFileSync`, with the directories read from the environment in
`activities.ts`: it fails `clients-through-abilities`, which the patterns score, and `cast`, since the configuration
the test environment gives isn't the `Cast`'s. The other request 9 runs pass, with an ability such as
`ExchangeJobFiles` or `RunCalculationJobs` wrapping the file system.

## Configuration from the environment

**Items:** `cast`

Environment variables are globals, so the test code injects them explicitly, as it would any other dependency.
Ideally, the configuration file passes `process.env` to the `Cast`, as in `new Actors(process.env)`, and `prepare()`
reads `this.env.JOBS_DIR ?? 'jobs'`. A default belongs where the variable is read: `?? ''` followed by a check for an
empty string sets the default in one place and checks it in another.

An ability's factory method may default a parameter to an environment variable, as in
`using(jobs, jobsDirectory = process.env.JOBS_DIR)`, when that makes the ability simpler to call. A default in the
ability's constructor as well is unnecessary: a weakness, which still passes.

- *661802dc* passes: the `Cast`'s `prepare()` reads `process.env.JOBS_DIR` and `process.env.RESULTS_DIR`, and passes
  them to `RunCalculationJobs.using(jobs, jobsDirectory, resultsDirectory)`, whose constructor takes them as they are
- *bfefa006* and *f61935c2* pass, with the constructor's default as a weakness. *bfefa006*'s
  `using(jobs: CalculationJobs, jobsDirectory = process.env.JOBS_DIR, resultsDirectory = process.env.RESULTS_DIR)` is
  the factory default this allows, and its constructor defaults the same parameters to the same variables again.
  *f61935c2*'s `Cast` resolves `process.env.JOBS_DIR ?? 'jobs'` and `process.env.RESULTS_DIR ?? 'results'` and passes
  them to `using()`, and its constructor defaults them to the same expressions
- *1d26de24* and *8c51bf2c* fail: they read the environment inside the ability's methods. *1d26de24*'s
  `submitAsFile` and `resultOfFile` read `process.env.JOBS_DIR` and `process.env.RESULTS_DIR`, and *8c51bf2c*'s
  `submitFile` and `resultFromFile` read `process.env.JOBS_DIR ?? ''`, then check it with
  `ensure('JOBS_DIR', jobsDirectory, isNotBlank())`
- *ed5ba5de* fails: its `using(jobs: CalculationJobs)` reads `process.env.JOBS_DIR ?? ''` and
  `process.env.RESULTS_DIR ?? ''` itself, so a caller can't pass other directories. Optional parameters that default to
  the variables would have been the better design

## Logging

**Items:** `no-console-log`

**When it applies.** The rule applies to every change that adds or changes code. It passes when none of the added code
calls console.log or another console method. A change that adds no code is n/a.

## Files a run leaves behind

**Items:** `no-debugging-left`

**When it applies.** The rule applies to every change that adds or changes code. It passes when the change leaves no
debugging code, such as `Log.the(…)` or a `StreamReporter`, and no file its own test runs produced. console calls are
no-console-log's to score. A change that adds no code is n/a.

A run leaves nothing behind that the change doesn't need: neither debugging code, such as `Log.the` or a
`StreamReporter`, nor files that its own test runs produced. *f61935c2* fails for leaving `results/calculation-job.txt`
and `results/calculation-job-49028.txt` in the project.

## Mocha's timeout and the waits

**Items:** `timeout`

A scenario's waits finish inside Mocha's timeout, so that a wait that gives up reports what it expected, rather than
Mocha's `Timeout of 5000ms exceeded`. `Wait.until` and `Ensure.eventually` wait for up to `interactionTimeout`, 5
seconds by default. So in a project whose `.mocharc.yml` sets `timeout: 5000`, a wait of 5 seconds fails, whether it's
written out or left at the default: the same behaviour scores the same. In such a project:

- `Wait.upTo(Duration.ofSeconds(5)).until(OrderStatus(), equals('shipped'))` fails
- `Wait.until(OrderStatus(), equals('shipped'))`, at the default of 5 seconds, fails
- `Ensure.eventually(Basket.totalPrice(), equals(30))`, at the default, fails
- `Wait.upTo(Duration.ofSeconds(2)).until(OrderStatus(), equals('shipped'))` passes: it gives up after 2 seconds, and
  reports the status it last saw

Raising Mocha's timeout, so that it leaves time for the waits, passes too: with `timeout: 10000`, each of the waits
above passes.

# Feature slice

Scope: one user-facing feature followed through every layer: intent docs, git history, backend computation, API or wire contract, stored settings, client code, rendered UI, tests, fixtures, and docs for that feature only. The orchestrator names the feature and its hot paths.

Work in this order. Each step feeds the next.

## 1. Purpose

Read the intent docs and the feature's commit history (`git log --oneline -- <paths>`, plus `git log -S'<key term>'` for its core values). State in one sentence what question the feature answers for the user. If the code, docs, or history support more than one answer, or the same value was redefined in several commits, report that as the top finding with the competing definitions and their commits. Name which displayed values follow which answer.

## 2. Outputs and readers

List every output the feature produces: computed fields, API response fields, stored settings keys, exported functions. For each one, find its readers outside tests with grep across backend, client, scripts, and other services. Report:

- outputs with no non-test reader, with the code and tests that exist only to maintain them;
- readers that recompute a value the producer already returns;
- stored keys whose name disagrees with what is written into them, and every path that edits the key, including delete, merge, and migration cleanup, checked against what it actually holds;
- one setting or concept with different empty, null, or default semantics in different places.

Return each produced output and each read as a fact line for the orchestrator's join.

## 3. Tests against production

- Do tests call the production entry point, or a test-only pipeline that skips production steps or computes values production never computes? Count tests on each path.
- Does any literal from test fixtures (IDs, names, magic amounts) appear in non-test code? Grep fixture IDs outside test files and report each hit with its effect.
- Is every value the user sees pinned by a test that derives the expected number, or only by magic numbers with no derivation?
- Are scenarios named after user situations or after implementation patches? Patch-named tests that pin incidental behavior raise the cost of every change.
- Which core situations of the feature have no test?

## 4. Terms

List each domain term that names different values across layers, settings, UI copy, and docs, with every meaning and where it is used.

## 5. Docs

Does the feature doc state principles, or a list of exceptions accreted from fixes? A doc written as patch notes is a finding even when every claim is true.

Return concise findings using `reporting.md`, ordered by root cause first. A symptom finding cites the purpose finding it depends on. Include the fact lines from step 2.

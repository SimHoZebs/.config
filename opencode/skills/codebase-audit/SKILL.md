---
name: codebase-audit
description: Audit a codebase with parallel read-only subagents, feature-sliced and layer-scoped, then join and dedupe their facts. Use when the user asks for an audit, optimizations, improvements, cuts, LOC reduction, minimal clean architecture, or why a feature keeps being hard to change.
---

# Codebase Audit

Launch scoped read-only audits in parallel, join their facts across scopes, then dedupe. Do not run one umbrella prompt.

Shared reference directory: `~/.config/opencode/prompt-references/code-audit/`.
Resolve the reference filenames below from this directory.

Two kinds of scope run together:

- **Feature slices** follow one user-facing feature through every layer: its purpose, its outputs and their readers, its tests, and its terms. Problems that live between layers surface here.
- **Layer scopes** inspect one technical layer across the repo for known smells.

Lens homes: feature coherence, output consumers, tests against production, and cross-layer terms in `feature-slice`; state ownership and render performance in `frontend-state`; client domain logic in `frontend-domain`; design vocabulary plus visual ownership plus composition plus layout plus responsive behavior plus interaction plus accessibility in `ui-ux`; type safety and duplicated mechanisms in `contracts-types`; file placement plus test infra plus deps plus error handling plus config sprawl plus security plus bundles in `deploy-build-test`; verification in `reporting.md` plus Rules; docs plus decision logs plus doc-code consistency in `doc-audit-reference`.

## Phase 0 — Pick the feature slices

Skip this phase when the user names the features.

Rank features by change pressure from git history, read-only:

```bash
git log --since=90.days --name-only --format= -- . | grep -v '^$' | sort | uniq -c | sort -rn | head -40
git log --since=90.days --oneline | grep -iE 'fix|revert|restore|again|instead|rework' | head -60
```

Group hot paths into features by shared names across backend, frontend, and docs. Weight repeated fix, revert, and restore commits on one feature above raw volume, and weight commits that redefine the same value or rule highest. Pick the top two or three features. State the ranking and its evidence in one short table before launching.

## Phase 1 — Launch scoped subagents in parallel

Use one `subagent` with `agent: explore` or `agent: general` per scope below, all in one parallel block. Each agent reads its one scope reference and `reporting.md`, and no other scope reference. Each stays read-only. No edits, no commits.

Apply the checks across each assigned area, including existing issues. A diff can provide context but does not limit the audit to new or changed code.

1. `feature-slice.md`, once per picked feature. Give each agent the feature name, its hot paths from Phase 0, and the intent docs that describe it.
2. `backend-domain.md`
3. `backend-api-persist.md`
4. `frontend-state.md`
5. `frontend-domain.md`
6. `ui-ux.md`
7. `contracts-types.md`
8. `deploy-build-test.md`
9. `doc-audit-reference.md`

Every scope returns findings using `reporting.md` plus a **facts** list for the join: each output it saw produced (API field, stored key, exported value) and each value it saw read, with path and line. Facts are short lines such as `produces summary.safeToSpend backend/.../forecast.go:197` or `reads summary.fundingRoom frontend/.../Budget.tsx:108`.

## Phase 2 — Join facts across scopes

Before deduping, join the facts lists from every scope:

- An output produced with no reader in any scope becomes a finding unless a scope shows an external consumer.
- A reader that recomputes a value another scope reports as already produced becomes a duplicate-logic finding.
- A stored key whose producer and reader disagree on what it holds becomes a finding, including cleanup or migration paths that edit it.
- One term that names different values across scopes becomes a terminology finding.

Verify each joined finding with a grep before filing it. A join finding cites both sides.

## Phase 3 — Dedupe with one vocabulary

Build an alias table first. Group every finding by concept, not by term. Different code names for one behavior become one row. Pick one user term per concept. Use the repo glossary or intent docs when they exist. Else use UI labels the user clicks or sees.

Rewrite all findings to the picked term. List retired aliases in one short table so the user sees what got merged. Aliases that the codebase itself uses inconsistently are also a finding from Phase 2; the table only cleans the report.

Assume the user never read code. They know the app only from clicks and results on screen.

Order findings by root cause first: a feature with an unresolved purpose outranks the symptoms it causes, and the symptoms cite it.

Write the findings directory in the audited project root:

- `audit-findings/README.md` — index table with one row per finding: ID, title, scope, status. Put the retired aliases table here too.
- `audit-findings/NNN-short-slug.md` — one file per independent finding, including documentation findings. Number files in presentation order. Do not bundle several findings into a category file.

Each finding file starts with:

```yaml
---
id: 001
title: <short finding title>
scope: <scope reference name, feature-slice:<feature>, or join>
status: needs-review
---
```

Status values: `needs-review`, `accepted`, `rejected`, `deferred`, `implemented`, `superseded`. Every finding starts at `needs-review`. The body follows `reporting.md`: background, direct change, references with paths and line numbers, verification.

## Phase 4 — Work through the findings

Present findings from the directory one at a time unless the user asks for the full list or a batch. When the user decides on a finding, update the record in the same turn:

- Change `status` in the finding file's frontmatter. Preserve `id`, `title`, `scope`, and existing decision, reference, and verification content.
- Update the matching row in `audit-findings/README.md`.
- Add a `## Decision` section with the reason when the finding is rejected, deferred, or superseded. Do not add a decision note to accepted findings.
- Record the commit or verification result in an accepted finding when the change lands, then set it to `implemented`.

Never delete or renumber finding files during the session. A finding that no longer applies becomes `superseded`, with the replacement ID in its `## Decision` section.

When a feature slice reports an unresolved purpose, offer one decision to the user before its symptom findings: what the feature is for, with the evidence for each reading. Symptom findings that depend on the answer stay `needs-review` until it is made.

For a feature cleanup the user accepts, offer a behavior-preserving plan that starts with a safety net: tests that pin every value the user sees, built through the production entry point, before any deletion or move.

## Explain the finding directly

Read `reporting.md` before presenting findings or writing finding files. Its explanation format applies to subagent reports, the final discussion, and finding files.

Establish only the background needed to understand the recommendation, then state the actual action. If the recommendation is to merge two implementations, say so. Do not disguise implementation consolidation as a shorter runtime workflow.

File docs-only observations as their own finding files, and keep a separate short section for them in the audit discussion. Keep the alias list short and plain-worded. Never ask permission-to-continue questions; proceed only on the user's go-ahead.

## Rules

- Inspect real code.
- User statements set intent. Code plus tests plus logs set behavior. Git history is evidence about change pressure: repeated redefinitions of one value or rule indicate an unresolved concept, not just noise. History is not evidence of current behavior.
- Quantitative claims need measures.
- One term per concept in final output. Aliases live only in the alias table.
- Run a check only when docs show it is local and non-mutating. Stop when the check would write files. Report the side effect.
- Keep the findings directory and its README index in agreement after every status change.
- Stop a scope when more scans cannot change its findings.

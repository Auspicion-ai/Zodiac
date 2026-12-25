# AGENTS.md — Design-phase skill: L1/L2/L3 responsibility, per-component subagents, and adversarial review

**Skill ID:** `design-phase-l1-l2-l3-per-component-subagents-adversarial-review`
**Applies to:** Provident-family projects under `/Projects` and new adjacent projects such as `Emerald`.
**Use when:** planning or changing a contract, architecture, security boundary, component interface, or design corpus — before implementation, and for contract/design changes during implementation.

> This is a process skill, not a product specification. In a new project, set up the project’s own `strata/` (or equivalent) corpus and derive its own decisions, IDs, vocabulary, and tests. Do not copy another project’s decisions as if they were already ruled for this project.

---

## 1. Non-negotiable operating rules

1. **No layer judges its own design.** Authors draft; independent read-only reviewers diagnose; owners fix; the user/architect rules architectural decisions.
2. **L1 owns direction and cross-cutting decisions; L2 owns interfaces; L3 owns implementation design.** Keep those responsibilities separate.
3. **Integration crosses boundaries only through declared interfaces.** A subdivision must never reach into a sibling’s internal files, state, or implementation details. Dependency cycles are defects.
4. **A decision is recorded, not buried in prose.** Open architectural choices are presented as `D-xx` options with evidence, consequences, and affected surfaces; the user/architect accepts or rejects them. Subagents do not invent new architecture.
5. **Canonical facts have one source.** Refusals, limits, cookies, core record fields, fault points, provider ports, layout paths, and retired tokens live in machine-readable canonical files, are propagated by a generator, and are checked by a deterministic lint gate. Do not hand-copy normative censuses into long prose.
6. **Adversarial review is mandatory and independent.** A design or unit is not done because its author approves it. A read-only adversarial pass must attack the design before the freeze and record findings, dispositions, and follow-ups.
7. **Every malformed input has an asserted refusal, structured error log, and no-mutation/no-throw check.** Happy paths alone do not close a design.
8. **No implementation during the design phase.** The design phase produces contracts, signatures, tests/cases, attack surfaces, decisions, and review artifacts. Implementation starts only after the design corpus is frozen (or after the owning gate approves a contract change).
9. **Per-component subagents are the default unit of research, design, and planning.** Whenever work spans more than one component/subdivision, split it per component BEFORE starting and delegate each component's research, design, and planning to its own independent subagent. Do not research, design, or plan multiple components inline in one agent pass, and do not let one subagent author the design of several components. The coordinator/L1 layer integrates interfaces, decisions, and cross-component findings; it does not replace the per-component work with a single monolithic pass.

---

## 2. The three responsibility layers

### L1 — Project plan, architecture, and global gates

**Owns**

- Product goals, non-goals, problem statement, and the adopted implementation plan.
- Top-level architecture and cross-cutting trade-offs: trust model, transport/journal model, deployment/network posture, data/durability posture, auth boundaries, browser/OS replacements, platform support.
- The subdivision map: named self-contained subdivisions, their boundaries, dependency order, and the rule that dependencies form an acyclic graph.
- Architectural decisions `D-xx`: problem, options (recommended option first), why a ruling is needed, consequences, affected components. Records accepted rulings and any binding principles attached to them; marks superseded decisions explicitly.
- End-to-end test plan: sessions, multi-action flows, long-run/soak checks, release gates, parity classes, acceptance thresholds.
- Global attack surface: global vector IDs (`AV-xx`), attacker profiles, battery IDs (`ATK-E2E-xx`), and the mapping from global threats to component ownership.
- Oracle/baseline strategy and exception register: what is compared, what is replaced by a web-host equivalent, what is a known park or accepted user hazard, and the narrow match rule/surface for each exception.
- Review process: review scopes, severity definitions, dispositions, follow-up assignment, and freeze rules.
- Canonical single-source data and generation/lint tooling (usually in `strata/canonical/` and `strata/tools/`).

**Must not**

- Write implementation code, component internals, or L3 signatures on behalf of an L2/L3 owner.
- Hide an architectural choice in a vague sentence or let one subagent silently choose an architecture.
- Edit a component’s L2/L3 folders unless acting as the coordinator for an explicitly assigned cross-cutting fix; even then keep changes limited to the ruling/alignment being applied.
- Reopen an accepted decision without evidence of a direct contradiction; contradictions must be escalated as a new decision or blocker.

**Artifacts (typical)**

```text
strata/L1/implementation-plan.md
strata/L1/module-map.md
strata/L1/e2e-test-plan.md
strata/L1/attack-surface-analysis.md
strata/L1/oracle-and-exceptions.md
strata/L1/L3-authoring-guide.md
strata/L1/reviews/...
strata/canonical/{refusals,limits,contracts}.json
strata/canonical/generated/...
strata/tools/docs-generate.mjs
strata/tools/docs-lint.mjs
```

### L2 — Subdivision contract and interface boundary

Each L2 subdivision is one self-contained interface boundary under `strata/L2/<subdivision>/`.

**Owns**

- `interface.md`: goals and use cases, what the subdivision **provides**, what it **consumes**, its ownership paths/modules, exact public types/operations/ports, invariants, integration rules, refusal/limits references, and dependencies/consumers.
- `detailed-plan.md`: implementation-facing design for the subdivision within that interface — state model, operations, failure handling, persistence/security boundaries, bounds/limits references, test seams, and observability.
- `integration-cases.md`: the integration test catalog with stable IDs (`<PREFIX>-IT-nn`) covering happy paths, malformed/invalid input, boundary/race/failure behavior, required structured error-log assertions, attack-vector coverage (`AV-xx`), and parity classification where applicable.
- Delegation of the three L3 documents (`L3/design.md`, `L3/unit-tests.md`, `L3/attack-surface.md`) for that subdivision.

**Boundary rules**

- Another subdivision may integrate only through this declared interface surface; never import or mutate a sibling’s internal files/state.
- Consume shared canonical names and provider ports instead of duplicating their tables.
- If a finding requires a new architecture or cross-boundary behavior, do not choose it: mark the affected places `Pending architectural decision D-xx` and route it to L1/user ruling.
- When a ruling lands, apply it consistently to the assigned L2 docs and their L3 docs, add/adjust integration cases, and remove the pending marker.
- A dependency cycle or hidden back-edge is a defect and must be fixed through a provider port/event seam or a changed L1 dependency ruling.

### L3 — Component implementation design, unit tests, and attack surface

Each L2 subdivision owns exactly three L3 files under `strata/L2/<subdivision>/L3/`.

**`design.md`**

- Scope, responsibilities, boundaries, file/module map, dependencies and consumers.
- Planned TypeScript-style signatures: class names, constructors, methods/functions, parameter and return types (`Outcome<T>` / `Promise<Outcome<T>>`), typed inputs, typed refusal results, state transitions, and invariants.
- Validation order and error/refusal/log contract: canonical refusal names, required log fields (`level`, `subsystem`, `event`, `operation`, `refusal`, `correlationId`/`requestId`, `subject`/`field`, redacted `detail`), where logs are emitted, and what must never be logged (secrets, tokens, cookies, capability material, raw host paths, request bodies, stack traces to clients).
- Happy-path behavior, malformed/invalid behavior, no state mutation on refusal, and mappings to relevant `AV-xx` vectors.

**`unit-tests.md`**

- Unit harness/fixtures, deterministic clock/fault seams, and fixed ids/bytes where determinism matters.
- Case table with `<PREFIX>-UT-nn` IDs covering:
  - Happy path for each signature/operation.
  - Malformed/invalid input: wrong shape/type, missing/extra key, edge values, oversize/depth/timeout, wrong state/authority/origin.
  - Error-log assertion for **every** malformed/invalid case: structured host log/refusal record with expected severity, canonical refusal, field/subject, correlation/request id, redaction, and no uncaught throw/unhandled rejection.
  - Attack-vector unit cases mapped to global `AV-xx` IDs.
- **Integration-test review** section: list existing `<PREFIX>-IT-nn` cases reviewed for happy path, malformed/invalid input, error-log assertions, and attack vectors; classify covered/partial/missing; recommend exact missing L2 cases (feature, refusal, assertion).

**`attack-surface.md`**

- Trust boundaries, assets, attacker capabilities, preconditions.
- Local vector table mapped to global `AV-xx`: vector, attacker capability/preconditions, impact, mitigation/canonical refusal, unit test ID, E2E battery ID `ATK-E2E-xx`, integration-test anchor/review status.
- Explicit happy-path/control assertion, malformed/invalid negative, error-log verification, and any accepted exception (with the exact accepted exception reference).
- Cross-reference the global L1 attack-surface analysis and E2E battery. Never invent new global vector IDs.

**L3 limits**

- Only write inside the assigned `strata/L2/<subdivision>/L3/` directory.
- Do not edit L1 docs, canonical JSON, shared tooling, sibling L2/L3 docs, or production code during the design phase.
- Do not invent refusal names, limit keys, cookie names, provider ports, fault points, global `AV-xx` IDs, or unregistered integration case IDs. Use canonical sources or report a gap to the coordinator.
- Do not add long duplicated normative paragraphs; reference the canonical source instead.
- Do not hand-edit generated canonical-reference blocks. The coordinator runs `docs-generate` and `docs-lint` after edits/freeze.

---

## 2.4 Per-component subagent research, design, and planning

**A component is one L2 subdivision (or an explicitly bounded component in the subdivision map).** The default execution model for design-phase work is: the coordinator/L1 scopes the component roster and dependency waves, then **one independent subagent per component** carries that component's research, design, and planning. This is mandatory for multi-component work; a single-agent pass across several components is a process defect even if the resulting prose looks consistent.

### Why per-component subagents are mandatory

- **Local reasoning and ownership.** Each component has its own state, failure modes, attack surface, tests, and dependency edges. A per-component agent can read its full contract and cases closely instead of skimming many components.
- **Parallel progress with clear boundaries.** Independent components can be researched and designed concurrently; dependent components proceed in waves once the upstream interface is drafted.
- **Separated authorship and review.** Component authors do not review their own component; the coordinator composes cross-component contracts; independent reviewers challenge each component and the cross-document set.
- **Context-budget safety.** A multi-component deliverable is split before starting so no one inline run loses detail or skips per-component tests/attack surfaces.
- **Traceable findings and decisions.** Per-component briefs make it clear which agent produced each interface, design, case set, and question, and which findings belong to which owner.

### Coordinator responsibilities before delegation

1. **Publish the component roster** from `L1/module-map.md` (or equivalent): component name, boundary, owned files, provided/consumed surfaces, dependencies, and assigned ID prefix.
2. **Order the dependency waves** from the acyclic graph: foundation/shared contracts first, then independent/parallel components, then composition/packaging/oracle components that consume them.
3. **Write one explicit brief per component subagent** containing:
   - component name and single boundary; owned directories/files (e.g. `strata/L2/<component>/` and its `L3/`);
   - inputs allowed to read: L1 plan/module map/E2E/oracle/attack-surface, canonical source, and the declared interface documents of dependencies/consumers — never a sibling's internal implementation or another component's secret design notes;
   - research questions, required deliverable files, required IDs/sections, and the current decision state (`D-xx` ruled vs `Pending architectural decision D-xx`);
   - hard scope rules: no code, no L1/canonical/tools edits, no other component's files, no invented refusals/limits/IDs, no new architecture decisions;
   - required report shape: what was produced, evidence/citations, open questions, cross-component risks/findings for the coordinator, and any tests/cases that could not be specified;
   - instruction to stop and return a question to the coordinator rather than guessing when a cross-component decision is missing.
4. **Record the delegation map** (component → subagent/task → output artifacts → dependency wave → reviewer) in the coordinator notes or review/action record. A multi-component deliverable with no delegation map is a review finding.
5. **Keep L1 integration in the coordinator.** After component drafts return, the coordinator reconciles provider ports, dependency direction, shared schemas, canonical names, and cross-component interface conflicts, and escalates unresolved choices as `D-xx`.

### Subagent phases per component

Each component subagent performs its work in three explicit phases, with reports between phases when practical:

1. **Research (read-only unless the brief says otherwise).** Inventory the component's scope, owned paths, declared capabilities/providers/consumers, existing integration/unit cases, threats (`AV-xx`), assumptions, and unanswered questions. Cross-check the L1 map and dependency interfaces for contradictions. Return evidence with exact citations; do not edit other components or invent architecture. Research subagents may run in parallel for every component and may be separate from the design author.
2. **Design (component-scoped authoring).** Author the component's L2 `interface.md`, `detailed-plan.md`, and `integration-cases.md` and/or its L3 `design.md`, `unit-tests.md`, and `attack-surface.md` only in the component's assigned directory. State provided/consumed interfaces, state/invariants, planned signatures, validation/logging/refusal contracts, happy/malformed/error-log/attack cases, integration-test review, and accepted exceptions. Mark any unresolved cross-component issue `Pending architectural decision D-xx` and report it to the coordinator.
3. **Planning (component implementation plan and verification plan).** Produce the component's detailed implementation plan, dependency/ordering requirements, test-fixture/seam needs, migration/rollout notes, and verification gates. The component subagent proposes its local ordering and risks; the coordinator/L1 owns global construction order and integration gates.

### Parallelization and review rules

- Run component research and authoring in **parallel waves** where dependencies allow; never let a downstream component author against an unpublished upstream interface.
- **One subagent authors one component's design**; a subagent must not write multiple components' L2/L3 docs in one task. Cross-component changes are assigned only by the coordinator as explicit ruling-application tasks.
- **The author of a component is never its adversarial reviewer.** Reviewers are independent read-only agents assigned per component or per cross-component scope; the coordinator combines component findings and checks for contradictions between them.
- If a component finding implicates a sibling or shared contract, the component subagent reports the finding/citation to the coordinator instead of editing the sibling or silently changing the shared contract.
- When a ruling lands, the coordinator sends a narrow per-component application brief to each affected component subagent (only the affected files, exact ruling, required case updates, and pending-marker removal). Do not broadcast an open-ended rewrite.


---

## 3. Design corpus rules and canonical freeze

### Recommended layout

```text
strata/
  README.md
  L1/                         project plan, module map, E2E plan, global attack surface, oracle/exceptions, reviews
  L2/<subdivision>/
    interface.md              boundary contract and public surface
    detailed-plan.md          subdivision design within that boundary
    integration-cases.md      <PREFIX>-IT-nn cases
    L3/
      design.md               planned signatures, state, failure/logging contract
      unit-tests.md           <PREFIX>-UT-nn cases + integration-test review
      attack-surface.md       local vectors mapped to AV-xx / ATK-E2E-xx
  canonical/                  single-source JSON for contracts/censuses
    generated/                generated markdown views; never hand-edit
  tools/
    docs-generate.mjs
    docs-lint.mjs
```

### Canonical facts / generated docs

- Put shared enumerations and machine-readable facts in canonical JSON (or equivalent single source), not in hand-maintained copies across documents.
- Generate human-readable views and inject the canonical-reference block into every L1/L2 document.
- Run after contract edits:

```sh
node strata/tools/docs-generate.mjs
node strata/tools/docs-lint.mjs
```

- A freeze gate requires: generator check clean, lint exit 0 (0 errors), no unexplained new Blocker/High finding, and no stale pending-decision marker.
- Keep duplicated-long-line warnings under a ratchet budget; reduce duplicates by replacing them with canonical references rather than copying prose again.
- Future reviews after a freeze are **delta-only**: changed files + generated diffs + lint output. Do not start another full-corpus prose sweep unless a new canonical source is being introduced.

---

## 4. Adversarial design review process

### Roles

| Role | Authority | Guardrails |
|---|---|---|
| **User / Architect** | Owns product direction and rulings | Decides `D-xx` options; accepted rulings are binding until explicitly superseded |
| **L1 coordinator** | Scopes reviews, integrates rulings, owns L1/canonical/tools | Does not silently decide open architecture; coordinates cross-component alignment and freeze |
| **Per-component research subagent** | Read-only research for one component | Inventories boundaries, providers/consumers, cases, risks and questions with citations; no edits, no architecture decisions |
| **Per-component design/planning subagent** | Writes one component's L2/L3 docs and local plan | Owns only its assigned component directory; no other components, L1, canonical, tools, or code; marks decision blockers instead of deciding them |
| **Adversarial reviewer** | Read-only examiner | Never edits or patches; returns findings with citations and severity; hunts defects, not style preferences |
| **Fix subagent** | Applies assigned non-decision fixes/rulings | Limited to assigned folders; adds/updates cases; marks decision blockers instead of deciding them |
| **Implementer (later phase)** | Implements after design freeze | Does not redesign contracts; contract gaps route back to the owning layer |

### How adversarial reviewers are assigned

Run independent read-only reviewers in parallel over overlapping scopes so contradictions are caught from different angles. Typical scopes:

1. **Core security/runtime boundaries** — auth, host composition, profile durability, MCP surface, shared contract.
2. **Modules and services** — module system/channel/storage, dialogues, services, foundation declarations.
3. **Realm, journal, and channel** — realm runtime/store records, browser shell, event journal, realm channel, oracle harness.
4. **Cross-document / harness / packaging** — contradictions, stale claims, schema mismatches, packaging/oracle/release gates, missing test coverage.
5. **Domain-specific review** — UI/realm behavior, platform, or a post-freeze delta/canonical audit when needed.

Each reviewer reads the relevant L1 plan/module map/E2E/oracle/attack-surface, the L2 contracts, and the L3 designs/cases, and checks:

- Contradictions between L1, L2, and L3; stale wording; duplicated/renamed IDs.
- Trust-boundary mistakes, privilege escalation, secret/capability leakage, origin/cookie/CSRF/session mistakes, injection/sanitization gaps.
- Races, TOCTOU, dual writers, ordering/fencing/compaction bugs, crash/recovery gaps, resource exhaustion/unbounded queues.
- Malformed/edge input, fail-closed behavior, no mutation on refusal, error-log schema/redaction, and absence of uncaught throw.
- Missing integration/unit cases, weak or absent assertions, wildcard expectations instead of canonical names, missing attack-vector mappings.
- Dependency cycles/back-edges, hidden coupling, ownership ambiguity, or a decision that the docs claim is settled but was never ruled.

### Finding format

Every finding must be concrete and attributable:

```markdown
### <FINDING-ID> — <Severity> — <one-line claim>

- **Type:** Defect | Risk/Question | Test gap | Decision conflict
- **Severity:** Blocker | High | Medium | Low
- **Citations:** exact file paths + section names/line numbers + case IDs
- **Why it matters:** concrete failure scenario, attack path, contradiction, or data loss
- **Recommendation / owner:** specific fix, affected component(s), and tests to add
```

Severity guide:

- **Blocker:** violates an accepted security boundary, makes the design internally impossible, permits dual authority/data corruption, or blocks implementation/freeze.
- **High:** security/data-integrity/durability/contract flaw that must be fixed before implementation or freeze.
- **Medium:** material inconsistency, missing hardening, or test gap; must be tracked and normally fixed in the pass.
- **Low:** editorial/ambiguity/hygiene issue; tracked, may be residual with an owner/recheck trigger.

Each review report ends with counts, top findings, and explicit statement: **REVIEW ONLY (no design docs or code changed)**.

### Triage and disposition loop

For each review pass:

1. **Collect and deduplicate findings.** Group duplicates by root cause; do not let one root cause generate contradictory fixes in different components.
2. **Classify:**
   - **Non-decision fix** — can be fixed inside an accepted decision. Route to one owner per file set; update L2/L3 docs, integration cases, unit cases, attack-surface mappings; remove stale claims.
   - **Decision-blocked** — requires an architectural choice. L1 writes a decision proposal (`D-xx`) with evidence, options (recommended first), consequences, and affected surfaces. The user/architect rules; record the ruling, binding principles, and date. Subagents apply it; until then, affected docs mark `Pending architectural decision D-xx` and do not invent an answer.
   - **Accepted exception / user hazard** — record explicitly with narrow affected surface, match rule, owner, reason, and recheck trigger. Never leave it implicit; never mask a whole surface with a broad wildcard.
   - **Stale/contradictory doc** — fix in the same pass; remove obsolete/pending markers and align cross-references.
3. **Assign fixes narrowly.** One fix subagent owns a defined component folder set; it does not edit other components, L1 docs, canonical JSON, or tools unless explicitly assigned as the canonical owner.
4. **Close the loop.** Update action lists/dispositions, record which findings are fixed/accepted/open, add missing tests/cases, and update L3 integration review closure notes.
5. **Re-review deltas.** A new independent adversarial pass reviews the changed docs (after canonical freeze, delta-only) focusing on unresolved Blocker/High findings, cross-doc consistency, and newly introduced contradictions. Repeat until convergence or the project owner accepts residual Medium/Low items with an owner and trigger.

### Non-convergence lessons to carry forward

- Full-corpus free-form prose passes over many components tend to churn: hand-copied censuses drift, section numbers rot, and contradictory fixes accumulate. **Freeze the canonical source, generate propagation, lint deterministically, and review deltas only.**
- A decision conflict is not a code bug: it belongs to the user/architect. Present options and consequences; do not let a subagent quietly pick one.
- An accepted decision is not reopened by a finding unless the finding demonstrates a direct contradiction or new evidence. Escalate it as a decision conflict instead.
- Read-only examiners diagnose; owners patch; the coordinator verifies. No layer reviews or approves its own work.
- The same adversarial habit persists into implementation: for each implementation unit, have an independent reviewer hunt edge cases, unauthorized access, malformed input, and missing tests before reporting done. Implementation itself follows red→green→verify.

---

## 5. Pre-report checklist for design-phase work

Before reporting a design document, review pass, or fix pass complete:

- [ ] Multi-component work was split into per-component subagent briefs before work started; I did not research, design, or plan multiple components inline in one pass.
- [ ] My work is scoped to one assigned component (or the coordinator explicitly assigned the cross-cutting integration/canonical task); I did not author another component's design.
- [ ] My brief/report records the component boundary, inputs read, outputs produced, unresolved cross-component questions, and coordinator escalation items.
- [ ] I edited only my assigned files/directories (or the explicitly assigned canonical/tool files).
- [ ] Every architectural question is either covered by a recorded `D-xx` ruling or marked `Pending architectural decision D-xx`; I did not invent architecture.
- [ ] L2 docs state provided/consumed surfaces, boundaries, invariants, dependencies, and integration rules; no sibling internals are referenced.
- [ ] L3 `design.md` has planned signatures, state/invariants, validation order, canonical refusals, and redacted structured-log rules.
- [ ] L3 `unit-tests.md` covers happy paths, malformed/invalid inputs, structured error-log assertions, attack vectors, and an integration-test review with covered/partial/missing classification.
- [ ] L3 `attack-surface.md` maps every local vector to global `AV-xx`/`ATK-E2E-xx` and names any accepted exception explicitly.
- [ ] Every integration case has a unique ID, concrete steps, expected outcome/canonical refusal, required log assertion where invalid, parity/exception class where applicable, and no wildcard expectation.
- [ ] Canonical names are taken from the single source; no invented refusal/limit/cookie/port/fault IDs; no retired tokens; no duplicated long normative paragraphs.
- [ ] Generated canonical-reference blocks are present; coordinator ran `docs-generate` and `docs-lint` with 0 errors (or the report says the coordinator gate is still pending).
- [ ] All review findings have a disposition (fixed, accepted exception, pending decision, or tracked residual with owner/recheck trigger).
- [ ] No production code was changed during the design phase.

---

## 6. Applying this skill to a new project (for example `Emerald`)

1. Read the project’s own brief/README and any existing `strata/` corpus first; do not assume Provident-Node’s decisions apply to Emerald.
2. Create the project’s own `strata/L1/**`, `strata/L2/<subdivision>/**`, `strata/canonical/**`, and `strata/tools/**` from its own goals and boundaries.
3. Draft L1 plan, subdivision map, E2E plan, global attack surface, and oracle/acceptance rules first; publish the component roster, dependency waves, and ID prefixes.
4. Assign one subagent per component for research, design, and planning: read-only research briefs first where useful, then write-scoped per-component L2/L3 authoring briefs. Run independent components in parallel; never research or author the whole project inline in one agent pass.
5. Freeze each L2 interface boundary before parallel L3 authoring; the coordinator integrates cross-component contracts and records the delegation map.
6. Run parallel independent read-only adversarial reviews per component and across components, triage into non-decision fixes vs architectural decisions, obtain user rulings, apply narrow per-component fix briefs, and record dispositions.
7. Freeze canonical single-source facts with generator + deterministic lint; from then on review deltas only.
8. Only after the design corpus is frozen, begin implementation under red→green→verify with independent adversarial verification per unit.

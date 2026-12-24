# Native and multi-pool workflow

This page describes the boundary between stock OpenCode agents and the
harness's managed routing path. It also documents the opt-in policy for using
independent subscription pools.

## Native Build, Plan, General and Explore

The generated profile enables OpenCode's stock `build`, `plan`, `general`, and
`explore` agents. They use the same OpenCode server and native model selection
as any other stock session. Their child calls keep the native subagent schema
and tool behavior, so a fresh native chat avoids managed task ownership.

Native agents bypass harness model routing, the 350-line large-file mediation,
and optional result compression. They still pass through the subscription
financial guard and native permission system. A native call cannot adopt a
managed child or take over an unfinished managed task. Native subagent dispatch
also waits while a registered harness writer is active in the workspace; this
is not a comprehensive lock on all native filesystem edits. Resume managed work with its recorded `taskId`/`workKey` through
`task_dispatch`; start a fresh native chat for independent stock work.

Use the visible `harness-*` roles (for example `harness-router` and
`harness-builder`) and `task_dispatch` when the task needs durable ownership,
write-path accounting, checkpoints, routing metadata, review evidence or sticky
continuations. Native eligibility is not a permission grant: OpenCode remains
the authority for tools, model access and approvals.

The generated profile keeps the historical unprefixed role IDs as hidden
compatibility aliases. Existing sessions and task records retain their exact
stored agent ID; resume those workers with that same ID. New handoffs should
use the visible prefixed ID. Role policy and safety checks understand both IDs,
while ownership and receipt identity remain exact.

## Enabling multi-pool routing

Tier references determine the provider allowlist. All-OpenAI tiers produce an
OpenAI-only profile; all-Anthropic tiers produce a Claude-only profile. Mixed
tiers enable both. Four tiers do not require four different models. No routing
policy is required for single-pool operation.

A policy can add approved candidates within one pool or across pools; only
an enabled policy's enabled candidates add providers. Quota reads use the enabled
runtime catalog and do not contact an absent provider. Cross-family review is
optional; same-family review works normally with one subscription.

Prepare a profile with an optional reviewed policy and separate provider setup:

```sh
python3 configure.py --models /absolute/path/to/models.json \
  --routing-policy /absolute/path/to/routing-policy.json
```

The example policy is [`config/routing-policy.example.json`](../config/routing-policy.example.json).
It is a disabled illustrative two-provider policy; remove unneeded candidates
and use IDs discovered in your own catalog. It lists candidates per role and uses
`provider/model#effort` catalog references. Candidates are capability peers in
the approved role; they are not ranked by API price, raw token counts or
provider brand. The policy may include OpenAI and Anthropic, but Claude also
requires the reviewed Claude Code OAuth artifact with extra usage disabled.

Every fresh routed admission checks the selected provider's live, sufficiently
fresh windows, the native catalog and the financial boundary. OpenAI and Claude
windows are independent. A Claude Fable candidate requires a matching scoped
model limit; an account window alone is insufficient. The adapter reads the
currently selected Claude OAuth identity. The standalone quota command cannot
do that; it reports the plugin's last cached Claude snapshot with its age and a
staleness marker (advisory only, never admission evidence), or unknown with
`adapter_unavailable` when no cache exists.

After admission, the selected model is sticky for continuations and retries do
not switch providers. A fresh admission can choose another eligible candidate;
`resetModel: true` clears override metadata while retaining an admitted route, while an explicit
manual model override wins. Unknown, stale or exhausted telemetry retains the
configured role or fails the separate admission guard; it does not authorize a
paid fallback.

## Independent pacing within capability peers

The pools remain separate. For example, 60% used on Codex and 20% used on Claude
are two account observations, not 80% of a combined allowance. Each usable window
has its own duration, reset, elapsed target and `pace_delta`. A missing weekly
meter is unknown; the other provider's meter never fills it in.

Only the approved candidates for the requested role compete. This keeps routine
worker choices, ordinary implementation peers and stronger review/debugging peers
within their configured capability level. Equal effort labels across families do
not establish equivalent capability; maintain those mappings using accepted work.

For new work the selector prefers healthy candidates over pressured ones. It uses
the most constraining applicable weekly pace, including a matching model-scoped
weekly limit, rather than whichever window happens to be first. Behind-pace
capacity gets a continuous preference, with additional bounded urgency as its own
reset approaches. Two pools far behind pace no longer tie just because both
exceeded a fixed score cap. Weekly usage above 90% alone does not penalize a pool
near reset when it remains on pace and above the reserve; short-window pressure,
scoped locks/exhaustion and financial checks still constrain selection.

Selected routes retain a small numerical pacing explanation in dispatch status.
This is advisory evidence, not a capacity reservation or a dollar estimate. Other
clients may consume allowance between observations. The harness does not launch
work merely to drain a pool, escalate tiers solely for consumption, move admitted
workers between providers, or retry a denial through another subscription.

## Task-fit preferences

Policy version 1 accepts an optional `taskFit` map on each candidate. The rule
belongs to that exact `provider/model#effort` reference, rather than the whole
provider family or every reasoning setting. Existing policies without the field
retain quota-based peer selection.

The keys are `general`, `exploration`, `mechanical`, `implementation`, `debugging`,
`architecture`, `testing` and `review`. The dispatcher accepts optional
`routing.taskType`; otherwise the role supplies a backward-compatible default.
Maximum/coordinator default to `general`. Requirements and risk must be classified
honestly, and native tool permissions still determine what the worker can do.

A schematic candidate rule is:

```json
{
  "ref": "openai/<discovered-model>#<supported-effort>",
  "taskFit": {
    "debugging": {
      "band": "preferred",
      "evidence_status": "supported",
      "evidence_ref": "your-reviewed-validation-receipt"
    }
  }
}
```

Replace the model/effort placeholders with catalog references. Only a
`supported` + `preferred` rule with a nonblank evidence reference establishes a
preference. The reference is bounded to 240 characters with no newlines; it is
kept in private configuration and is not read, uploaded or copied into routing
status. It declares reviewed evidence; the router does not independently verify
that receipt. `acceptable` and `provisional` rules may omit the reference.
Malformed rule types, unknown task types or invalid supported preference evidence
fail with `ROUTING_POLICY_INVALID`.

Routine normal-risk work balances approved adequate peers by quota. Standard
normal-risk work ranks healthy pools first, then supported task-fit preference,
then independent-review and quota preferences within that group. A healthy
acceptable peer can therefore replace a pressured or unavailable preferred peer
for a fresh assignment. Complex or high-risk work restricts automatic selection
to supported-preferred candidates when any are declared for that role/task.
If none can be selected, configured fallback must itself be an exact preferred
reference or the dispatcher raises `ROUTING_TASK_FIT_UNAVAILABLE`. This never
approves spending or replaces an admitted worker. Explicit model overrides still
pass through the normal financial/native gates, and continuations retain their
admitted choice and fit explanation.

Local policy validation runs separately from advisory telemetry. A failed quota
read cannot erase a fit floor; unknown pools retain their normal admission
limitations. The selected route records sanitized `taskFit` metadata and a small
decision explanation. The initial example and live policy use neutral acceptable,
provisional rules because provider-specific comparative evidence is not yet
established. Use ordinary accepted work to review preferences; there is no
automatic training, preference promotion, extra benchmark call or token-burning
job. Update policy and the compatible plugin artifacts together at an idle point;
older plugin revisions do not implement these optional preference rules.

## Reviews and behavior profiles

The router decides whether a review is worth doing. Skip routine passing edits;
prefer one bounded review for security, concurrency/state, substantial architecture,
weak test coverage or repeated failed repairs. Give requirements, the diff and test
evidence before the author's conclusions. Reconcile findings and target repairs;
additional review needs a concrete unresolved risk, not spare quota alone.

For a managed review, pass `routing.reviewOfChildID` identifying the admitted
implementation worker and `routing.reviewIndependence: "preferred"`. The dispatcher
resolves the author's recorded model within the current task root. It prefers a
healthy capable peer from another family; same-family review remains valid when
an independent peer is unavailable. Report which actually ran.

Use `reviewIndependence: "required"` only when the user explicitly requires a
cross-family review. This requires a bound implementation worker and must fail
before execution if an eligible different-family model cannot be selected. It does
not authorize fallback, new subscriptions, additional spending or child replacement.
Legacy `reviewOf` model strings remain advisory hints, not verified provenance.
Single-pool installations retain normal and same-family review; a required
cross-family request can be unavailable. Direct native or slash-command reviews do
not automatically become provenance-bound harness reviews.

Behavior profiles are version-specific. The example policy marks every profile
`example_unvalidated`; replace its model references and record your own evidence.
No example claims measured capability or savings for another installation. Measure
accepted validation, confirmed review findings, repairs, user corrections,
elapsed time and observed quota windows. Do not infer behavior from provider
stereotypes, equal effort labels or API prices. Keep the task acceptance contract
stable while collecting evidence; a profile becomes useful through confirmed
findings and repairs, not a brand ranking.

## Limits

The planner and routing policy do not create a global concurrency reservation,
guarantee quota exhaustion, or promise subscription savings. Other clients can
consume the same allowance between observation and dispatch. Quota pace is
advisory and helps choose among already eligible candidates; it never invents
work, lowers a task's minimum capability, or triggers an automatic review.

The default root agent is `harness-router`. Enabling a policy does not replace native
permissions, financial admission, account identity checks or provider-specific
OAuth requirements. See [Claude subscription setup](CLAUDE-SUBSCRIPTION.md),
[usage controls](USAGE-CONTROLS.md), and [subscription pools](SUBSCRIPTION-POOLS.md)
for the related boundaries.

## Changing back to one pool

Supply all four tier references from the retained provider, then run
`configure.py --models /absolute/path/to/models.json --replace
--no-routing-policy`. This backs up the prior generated profile and any existing
managed routing policy, then removes that policy so it cannot silently restore
old dual-pool routing. It does not delete account credentials or change a running
service; review and activate the generated profile separately. Without
`--no-routing-policy`, `--replace` keeps an installed policy. An invalid one is an
error (exit 2, nothing written). Since 0.4.17 `harness-manage deploy` finds it in the
preflight and exits 7 before it changes anything. With `--skip-configure-check`, or a
release older than 0.4.17, the deploy restores the previous release and exits 5 instead. A `routing-policy.json` that is a
symlink is kept as it is and its target's mode is not changed.

Claude-only admission requires its reviewed OAuth adapter and disabled usage
credits; no Codex login or OpenAI financial-verification file is required. OpenAI
admission still requires its own OAuth/account and financial checks. Unknown quota
in an enabled pool never authorizes inference through a different provider.

## Executable verification and admission metadata

Use `harness-reviewer` for static analysis. Use `harness-verifier` with
`operation:verify` for executed checks; the dispatcher requires shell even when
the caller omits it from `requiredCapabilities`. Preserve an explicitly requested
`provider/model#variant`. The verifier does not implement repairs and its direct
edit tool is denied, but shell is not a read-only sandbox. Verification therefore
retains workspace write ownership and native command approval checks. Existing
workers keep their exact stored role; never replace an admitted child to change
capabilities.

Enabled policy requires complexity/risk metadata on every new managed assignment.
An existing admitted continuation may omit it and retain its route. Native Build
and Plan do not acquire this harness schema. A missing weekly meter is unknown,
not on-pace: known weekly pacing wins among otherwise comparable candidates, while
a single eligible pool with only short-window data remains usable. Stale reset
windows remain ineligible until a fresh observation supports admission.

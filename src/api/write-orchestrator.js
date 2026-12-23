/**
 * Phase 18 write-flow orchestrator (D-01, D-03, D-04).
 *
 * Sequences the Phase 18 pre-flight pipeline:
 *   1. validateActionShapes(actions, triggers, registry)  // Plan 02
 *   2. expandIfElse(sanitized.actions)                     // Plan 03
 *   3. createWorkflow / updateWorkflow                     // Phase 17, unchanged
 *   4. Compose response envelope: { ...workflow, partial, skippedActions, warnings }
 *
 * HARD-class skips (unknown-type, malformed-if-else, malformed-shape-rejected):
 *   - create saves what survived, with status forced to 'draft' (D-04)
 *   - update is refused as a whole, before any GHL call, so a live workflow
 *     never loses a step or trigger
 * SOFT class (malformed-shape-stripped) honors caller's input status. WARN
 * never forces.
 *
 * Catches expander throws (err.class === 'malformed-if-else') and converts
 * into a skippedActions entry with the malformed if_else dropped from the
 * pipeline. Re-runs the expansion on the trimmed input (bounded loop).
 *
 * Phase 17's src/api/write-workflows.js is unmodified — createWorkflow and
 * updateWorkflow are invoked verbatim with the post-validation/post-expansion
 * actions array.
 */

import { validateActionShapes } from '../utils/action-shape-validator.js';
import { expandIfElse } from '../utils/action-expander.js';
import { createWorkflow, updateWorkflow } from './write-workflows.js';

/**
 * HARD-class set: forces draft on create (D-04), refuses an update. Exported so Plan 06's
 * EOI regression test and Plan 05's status-policy unit tests share the same
 * literal set.
 */
export const HARD_CLASSES = new Set(['unknown-type', 'malformed-if-else', 'malformed-shape-rejected']);

/**
 * Orchestrate a create_workflow call.
 *
 * @param {object} apiClient - GHL API client
 * @param {object} params - create_workflow params (Zod-validated by SDK already)
 * @param {object} registry - src/registry/action-shapes.json contents (passed by server.js)
 * @returns {Promise<object>} - { ...workflow, partial, skippedActions, warnings }
 */
export async function orchestratedCreate(apiClient, params, registry) {
  const inputStatus = params.status ?? 'draft';
  const inputActions = params.actions ?? [];
  const { sanitizedActions, sanitizedTriggers, skippedActions, warnings } =
    runPipeline(inputActions, params.triggers ?? [], registry);

  // regression: refuse to silently create an empty workflow.
  // If the caller supplied actions but every one was HARD-dropped
  // (unknown-type / malformed-if-else), creating a named-but-empty workflow
  // is worse than failing — the caller has no signal their actions vanished.
  // Guard is create-only and gates on non-empty INPUT with zero survivors, so
  // legitimate empty-create and partial salvage (some survive) are unaffected.
  // update's empty-actions is a valid "delete all steps" op, so this stays here.
  assertActionsSurvived(inputActions, sanitizedActions, skippedActions);

  const finalStatus = decideFinalStatus(inputStatus, skippedActions);

  // Phase 17 createWorkflow is invoked verbatim with sanitized+expanded actions
  const workflow = await createWorkflow(apiClient, {
    ...params,
    actions: sanitizedActions,
    triggers: sanitizedTriggers,
    status: finalStatus,
  });

  return composeResponse(workflow, skippedActions, warnings);
}

/**
 * Orchestrate an update_workflow call.
 *
 * @param {object} apiClient - GHL API client
 * @param {object} params - update_workflow params (workflowId + changes flattened)
 * @param {object} registry
 * @returns {Promise<object>}
 */
export async function orchestratedUpdate(apiClient, params, registry) {
  const { workflowId, ...changes } = params;
  // Only run shape pipeline on actions/triggers that were supplied.
  // updateWorkflow accepts partial change sets; if actions/triggers omitted,
  // skip validation/expansion for them entirely.
  const willValidateActions = Array.isArray(changes.actions);
  const willValidateTriggers = Array.isArray(changes.triggers);

  const { sanitizedActions, sanitizedTriggers, skippedActions, warnings } =
    runPipeline(
      willValidateActions ? changes.actions : null,
      willValidateTriggers ? changes.triggers : null,
      registry,
    );

  assertNothingDropped(skippedActions, warnings);

  const updatedChanges = { ...changes };
  if (willValidateActions) updatedChanges.actions = sanitizedActions;
  if (willValidateTriggers) updatedChanges.triggers = sanitizedTriggers;
  const workflow = await updateWorkflow(apiClient, workflowId, updatedChanges);
  return composeResponse(workflow, skippedActions, warnings);
}

/**
 * Run the validate → expand pipeline. Catches expander throws and converts
 * malformed-if-else into a skippedActions entry, then re-runs the expansion
 * on the trimmed input.
 *
 * Triggers don't go through expandIfElse (no scaffold contract for triggers).
 *
 * @param {Array<object>|null} actions - null = "not supplied; skip"
 * @param {Array<object>|null} triggers
 * @param {object} registry
 * @returns {{ sanitizedActions: Array<object>|null, sanitizedTriggers: Array<object>|null, skippedActions: Array<object>, warnings: Array<object> }}
 */
function runPipeline(actions, triggers, registry) {
  // Tier 1: shape validation
  const validation = validateActionShapes(
    actions ?? [],
    triggers ?? [],
    registry,
  );
  const skippedActions = [...validation.skippedActions];
  const warnings = [...validation.warnings];

  // Tier 2: expand if_else scaffolds (recursively, with malformed-if-else recovery)
  let sanitizedActions = validation.sanitized.actions;
  if (actions !== null) {
    sanitizedActions = expandWithRecovery(sanitizedActions, skippedActions);
  }

  return {
    sanitizedActions: actions === null ? null : sanitizedActions,
    sanitizedTriggers: triggers === null ? null : validation.sanitized.triggers,
    skippedActions,
    warnings,
  };
}

/**
 * Expand one top-level action at a time, so a malformed-if-else throw drops
 * (and names) the if_else that caused it. Each drop appends a skippedActions
 * entry.
 */
function expandWithRecovery(actions, skippedOut) {
  return actions.flatMap((action) => {
    try {
      return expandIfElse([action]);
    } catch (err) {
      if (err?.class !== 'malformed-if-else') throw err;
      skippedOut.push({
        class: err.class, // forwarded from expander (D-03 contract)
        kind: 'action',
        name: action.name ?? '(unnamed)',
        type: 'if_else',
        reason: err.reason ?? err.message, // err.reason from expander; fall back to message
      });
      return [];
    }
  });
}

/**
 * Refuse an update that would drop a step or trigger. The update replaces the
 * whole list, so saving the survivors would delete the dropped item from the
 * workflow, and forcing draft would switch a live automation off.
 *
 * @throws {Error} with .skippedActions, .warnings and .suggestion attached
 */
function assertNothingDropped(skippedActions, warnings) {
  const hardDrops = skippedActions.filter((s) => HARD_CLASSES.has(s.class));
  if (hardDrops.length === 0) return;

  const bad = hardDrops.map((s) => `${s.kind} "${s.name}" (${s.reason})`).join('; ');
  const err = new Error(
    `update_workflow refused. Nothing was changed: no write was sent to GoHighLevel. Bad: ${bad}.`,
  );
  err.suggestion =
    'Fix each item in skippedActions[]: use a type from the registry and supply the attributes ' +
    'that type needs (for if_else, use the then/else scaffold). Then send the update again. ' +
    'To remove a step on purpose, leave it out of the list.';
  err.skippedActions = hardDrops;
  err.warnings = warnings;
  throw err;
}

/**
 * regression guard: throw when a create supplied actions but ALL of them
 * were HARD-dropped, leaving zero survivors. Prevents silently creating an
 * empty workflow the caller didn't ask for.
 *
 * Only throws when:
 *   - the caller supplied a non-empty actions array (empty-create still works), AND
 *   - no actions survived validation/expansion (partial salvage still works).
 *
 * Keys on HARD classes so a create that drops everything gets a loud, actionable
 * error naming the offending types. Called from orchestratedCreate ONLY —
 * orchestratedUpdate has its own, stricter check (assertNothingDropped).
 *
 * @param {Array<object>} inputActions - caller-supplied actions (pre-pipeline)
 * @param {Array<object>} sanitizedActions - survivors after validate+expand
 * @param {Array<object>} skippedActions - skip records from the pipeline
 * @throws {Error} with .skippedActions attached when the guard trips
 */
function assertActionsSurvived(inputActions, sanitizedActions, skippedActions) {
  if (inputActions.length === 0) return; // legitimate empty-create
  if (sanitizedActions.length > 0) return; // partial salvage — some survived

  const hardDrops = skippedActions.filter((s) => HARD_CLASSES.has(s.class));
  if (hardDrops.length === 0) return; // not a HARD-drop situation — leave as-is

  const droppedTypes = [...new Set(hardDrops.map((s) => s.type ?? '(missing)'))];
  const err = new Error(
    `create_workflow: all ${inputActions.length} supplied action(s) were dropped as ` +
      `unrecognized (types: ${droppedTypes.join(', ')}). Refusing to create an empty ` +
      `workflow. Check the action \`type\` values against the action registry ` +
      `(src/registry/action-shapes.json) — the type names must match GHL's ` +
      `registry keys (or a known alias).`,
  );
  err.skippedActions = skippedActions;
  throw err;
}

/**
 * Decide final workflow status (D-04 force-draft policy).
 */
function decideFinalStatus(inputStatus, skippedActions) {
  const hasHardDrop = skippedActions.some((s) => HARD_CLASSES.has(s.class));
  return hasHardDrop ? 'draft' : inputStatus;
}

/**
 * Compose the response envelope. Always includes skippedActions[] and
 * warnings[] (possibly empty). partial = true iff any salvage activity occurred
 * (HARD or SOFT or WARN).
 */
function composeResponse(workflow, skippedActions, warnings) {
  const partial = skippedActions.length > 0 || warnings.length > 0;
  return {
    ...workflow,
    partial,
    skippedActions,
    warnings,
  };
}

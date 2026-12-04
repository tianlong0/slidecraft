/**
 * Forward PPT DSL v2 Authoring Engine — Public Facade.
 *
 * Decomposed into explicit-contract, single-responsibility submodules under
 * `./forward-author/` while preserving 100% backward-compatible public exports
 * and the strict zero-reference-cropping invariant.
 */

export type { BackdropPlanMode, BackdropLeaveSpaceSide, BackdropPlan, SafeZoneRect, LayoutSanityReport, ForwardAuthorSlideParams, ForwardAuthorSlideResult, AestheticQaRunSpec, AestheticQaPatch, VisualDoctorReextractRequest, VisualDoctorDecisionPayload, SlideHealthMetrics } from './forward-author/types';
export { VisionKeyRequiredError, VlmPlanningError } from './forward-author/types';
export { resolveSafeZoneRect, planStoryboardBackdropAllocation, resolveElementBleedMode, resolveImageLayoutRole, isEdgeSplitOrFullBleedPhoto } from './forward-author/layout-contract';
export { auditAuthoritativeItemsCoverage, isTextGroundedInAuthoritativeSpec, computeSlideStructuralHealth } from './forward-author/copy-reconcile';
export { runDeterministicLayoutSanityPass, harmonizeBorderlessSiblingColumnGroups } from './forward-author/typography-guard';
export { applyBackdropContrastShield, applyEdgeFadeAndScrimZones, applyDeterministicPhotoTextReadabilityScrims } from './forward-author/backdrop-scrim';
export { buildCrispVectorIconSvg } from './forward-author/vlm-svg-generator';
export { placeWebPhotoWhereReferenceShowsIt } from './forward-author/asset-hydration';
export { computePerceptualColorShift, runForwardAestheticVisionQa, auditAndRefineSlideAgainstReference } from './forward-author/vision-qa';
export { assignCardGroupIds, forwardAuthorSlideFromGrid } from './forward-author/orchestrator';

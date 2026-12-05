/**
 * Чистый шов приёмки выходов пула — тонкая обёртка над `@rarogcmex/pi-egress-core`.
 *
 * Экспорты и типы сохранены для совместимости с тестами и ops-скриптами.
 */
export {
  bodyMatchesExpectation,
  canonicalProxyEntry,
  combineVerdicts,
  mergeAccepted,
  normalizeProxyEntry,
  parseCandidateList,
  planIntake,
  pruneByDisplay,
  samplePassed,
  strictVerdict,
  targetAcceptsStatus,
  type BodyExpectation,
  type CanonicalEntry,
  type CombinedVerdict,
  type IntakeCandidate,
  type IntakePlan,
  type IntakeSample,
  type IntakeVerdict,
  type IntakeVerdictResult,
  type MergeResult,
  type NormalizedEntry,
  type ProbeTarget,
} from "@rarogcmex/pi-egress-core";

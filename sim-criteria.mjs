const actions = new Set(['continue', 'adjust', 'rollback', 'insufficient_evidence'])

export function parseCriteria(rule) {
  if (!Object.hasOwn(rule ?? {}, 'criteria') && !Object.hasOwn(rule ?? {}, 'insufficientEvidence')) {
    return null
  }
  if (Object.hasOwn(rule, 'success') || Object.hasOwn(rule, 'guard')) {
    throw new Error('Choose either written criteria or numeric conditions for this attempt.')
  }
  const { criteria, insufficientEvidence } = rule
  if (typeof criteria !== 'string' || !criteria.trim()
    || typeof insufficientEvidence !== 'string' || !insufficientEvidence.trim()) {
    throw new Error('Written criteria require nonempty "criteria" and "insufficientEvidence" strings.')
  }
  return { criteria: criteria.trim(), insufficientEvidence: insufficientEvidence.trim() }
}

export function parseAssessment(args) {
  if (args.length === 1) return null
  const [, flag, action, rationale] = args
  if (args.length !== 4 || flag !== '--decision' || !actions.has(action) || !rationale) {
    throw new Error('Use --decision <continue|adjust|rollback|insufficient_evidence> "<rationale>".')
  }
  return { action, rationale }
}

export function assess(rule, assessment, spent, recorded) {
  if (!rule?.criteria) {
    if (assessment) throw new Error('--decision is only available for written criteria.')
    return null
  }
  if (spent === 0 || recorded < spent) {
    if (assessment && assessment.action !== 'insufficient_evidence') {
      throw new Error('An empty or incomplete verification batch requires insufficient_evidence.')
    }
    if (!assessment) {
      const rationale = spent === 0 ? 'No new candidates in the verification batch.'
        : `Only ${recorded} of ${spent} candidates have a recorded fitness.`
      return { action: 'insufficient_evidence', rationale, source: 'automatic' }
    }
  }
  if (!assessment) {
    throw new Error('Read the batch with measure, then provide --decision and a rationale grounded in the saved criteria.')
  }
  return { ...assessment, source: 'optimizer' }
}

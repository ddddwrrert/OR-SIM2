import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { budgetReport } from './plugins/dsh-evolve-loop/src/budget.js'
import { candidateId, candidateOrdinals } from './plugins/dsh-evolve-loop/src/candidates.js'
import { merit, readPopulation } from './plugins/dsh-evolve-loop/src/population.js'
import { assess, parseAssessment, parseCriteria } from './sim-criteria.mjs'

const runDir = join(process.cwd(), 'run')
const memoryPath = join(runDir, 'sim_memory.json')
const usage = [
  'Usage (from the task folder):',
  '  node /path/to/sim-memory.mjs show',
  '  node /path/to/sim-memory.mjs measure',
  '  node /path/to/sim-memory.mjs begin "<problem>" "<evidence>" "<change and rationale>" "<prediction>" "<rule JSON>"',
  '  node /path/to/sim-memory.mjs finish "<observed outcome>" [--decision <action> "<rationale>"]',
].join('\n')

const metricMax = {
  best_improved: 1,
  valid_rate: 1,
  distinct_parents: 100,
  largest_parent_share: 1,
}

const comparisons = new Map([
  ['>=', (value, threshold) => value >= threshold],
  ['<=', (value, threshold) => value <= threshold],
  ['>', (value, threshold) => value > threshold],
  ['<', (value, threshold) => value < threshold],
])

function parseRule(raw) {
  const rule = JSON.parse(raw)
  const written = parseCriteria(rule)
  if (written) return written
  for (const name of ['success', 'guard']) {
    const condition = rule?.[name]
    if (name === 'guard' && condition === undefined) continue
    if (!condition || !Object.hasOwn(metricMax, condition.metric)
      || !comparisons.has(condition.op) || !Number.isFinite(condition.threshold)
      || condition.threshold < 0 || condition.threshold > metricMax[condition.metric]) {
      throw new Error(`Invalid ${name} condition. Specify metric, op, and a threshold in the metric's range.`)
    }
  }
  return { success: rule.success, guard: rule.guard ?? null }
}

function bestMerit(rows) {
  return Math.max(0, ...rows.map(row => merit(row.fitness)))
}

function measureBatch(candidateIds, population, bestBefore) {
  const rowsById = new Map(population.map(row => [row.id, row]))
  const rows = candidateIds.map(id => rowsById.get(id))
  const recorded = rows.filter(row => Number.isFinite(row?.fitness))
  const metrics = { recorded: recorded.length, best_improved: null, valid_rate: null,
    distinct_parents: null, largest_parent_share: null }
  if (rows.length === 0 || recorded.length !== rows.length) return metrics

  metrics.best_improved = Number(bestMerit(rows) > bestBefore)
  metrics.valid_rate = rows.filter(row => row.fitness !== 0).length / rows.length
  if (rows.every(row => typeof row.parent === 'string' && row.parent.length)) {
    const parents = new Map()
    for (const { parent } of rows) parents.set(parent, (parents.get(parent) ?? 0) + 1)
    metrics.distinct_parents = parents.size
    metrics.largest_parent_share = Math.max(...parents.values()) / rows.length
  }
  return metrics
}

function check(condition, metrics) {
  if (!condition) return null
  const { metric, op, threshold } = condition
  const actual = metrics[metric]
  return { ...condition, actual, passed: actual === null ? null : comparisons.get(op)(actual, threshold) }
}

function decide(rule, metrics) {
  const success = check(rule.success, metrics)
  const guard = check(rule.guard, metrics)
  if (guard?.passed === false) return { action: 'rollback', success, guard }
  if (success.passed === null || guard?.passed === null) {
    return { action: 'insufficient_evidence', success, guard }
  }
  return { action: success.passed ? 'continue' : 'adjust', success, guard }
}

async function loadMemory() {
  try {
    return JSON.parse(await readFile(memoryPath, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { problems: [], pending: null }
  }
}

async function saveMemory(memory) {
  await mkdir(runDir, { recursive: true })
  const temporaryPath = join(runDir, `.sim-memory-${randomUUID()}.tmp`)
  try {
    await writeFile(temporaryPath, `${JSON.stringify(memory, null, 2)}\n`, 'utf8')
    await rename(temporaryPath, memoryPath)
  } finally {
    await rm(temporaryPath, { force: true })
  }
}

async function main() {
  const [command, ...rawArgs] = process.argv.slice(2)
  const args = rawArgs.map(value => value.trim())
  const expectedArgs = new Map([['show', 0], ['measure', 0], ['begin', 5], ['finish', 1]])
  const allowedLength = expectedArgs.get(command) === args.length || (command === 'finish' && args.length === 4)
  if (!allowedLength || args.some(value => !value)) {
    throw new Error(usage)
  }
  const assessment = command === 'finish' ? parseAssessment(args) : null

  const memory = await loadMemory()
  if (command === 'show') {
    console.log(JSON.stringify(memory, null, 2))
    return
  }

  const budget = await budgetReport(runDir)
  if (!budget) throw new Error('Run the initial Organon batch before recording a strategy change.')
  if (budget.max !== 100) throw new Error('OR-SIM2 expects an Organon run with max_budget=100.')
  const ids = (await candidateOrdinals(runDir)).filter(ordinal => ordinal > 0)
    .sort((a, b) => a - b).map(candidateId)
  if (ids.length !== budget.used) throw new Error('Candidate state changed while reading the budget. Retry after the batch ends.')
  const population = await readPopulation(runDir)

  if (command === 'begin') {
    if (memory.pending) throw new Error('Finish the pending attempt before recording another change.')
    if (budget.remaining === 0) throw new Error('No candidate budget remains.')
    const [problem, evidence, changeAndRationale, prediction, rawRule] = args
    const rule = parseRule(rawRule)
    const existingIds = new Set(['c000000', ...ids])
    const bestBefore = bestMerit(population.filter(row => existingIds.has(row.id)))
    memory.pending = { problem, evidence, changeAndRationale, prediction, rule, bestBefore,
      usedBefore: budget.used, candidateIdsBefore: ids }
    await saveMemory(memory)
    console.log(JSON.stringify(memory.pending, null, 2))
    return
  }

  if (!memory.pending) throw new Error('No pending attempt. Record a prediction with begin first.')
  const { problem, usedBefore, candidateIdsBefore, ...attempt } = memory.pending
  const currentIds = new Set(ids)
  if (candidateIdsBefore.some(id => !currentIds.has(id))) {
    throw new Error('Candidates from before the attempt are missing. Check the task run directory.')
  }

  const previousIds = new Set(candidateIdsBefore)
  const candidateIds = ids.filter(id => !previousIds.has(id))
  const spent = candidateIds.length
  const measurements = measureBatch(candidateIds, population, attempt.bestBefore)
  const batchBudget = {
    usedBefore,
    usedAfter: budget.used,
    spent,
    candidateRange: spent === 0 ? null : [usedBefore + 1, budget.used],
    candidateIds,
  }
  if (command === 'measure') {
    console.log(JSON.stringify({ rule: attempt.rule, measurements, budget: batchBudget }, null, 2))
    return
  }

  const decision = assess(attempt.rule, assessment, spent, measurements.recorded)
    ?? { ...decide(attempt.rule, measurements), source: 'automatic' }
  const completed = {
    ...attempt,
    observedOutcome: args[0],
    measurements,
    decision,
    budget: batchBudget,
  }
  let entry = memory.problems.find(item => item.problem === problem)
  if (!entry) {
    entry = { problem, attempts: [] }
    memory.problems.push(entry)
  }
  entry.attempts.push(completed)
  memory.pending = null
  await saveMemory(memory)
  console.log(JSON.stringify(completed, null, 2))
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

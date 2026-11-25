'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { __testables } = require('../sales_learning_candidate_service')
const { resetStagedMeanCorrection } = __testables

function stageWithStrategy(strategy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mean-correction-'))
  fs.writeFileSync(path.join(dir, 'model_strategy.json'), JSON.stringify(strategy), 'utf8')
  return dir
}

function readStrategy(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'model_strategy.json'), 'utf8'))
}

const baseStrategy = () => ({
  targets: {
    ca_if_buy: { selected: 'model', mean_correction_factor: 1.24 },
    qte_if_buy: { selected: 'model', mean_correction_factor: 1.18 },
    price_if_buy: { selected: 'constant', mean_correction_factor: 1.05 }
  }
})

test('a feedback CA model resets only the CA correction factor', () => {
  const dir = stageWithStrategy(baseStrategy())
  try {
    assert.equal(resetStagedMeanCorrection(dir, ['ca_if_buy']), true)
    const strategy = readStrategy(dir)
    assert.equal(strategy.targets.ca_if_buy.mean_correction_factor, 1)
    assert.equal(strategy.targets.ca_if_buy.selected, 'model')
    assert.equal(strategy.targets.qte_if_buy.mean_correction_factor, 1.18)
    assert.equal(strategy.targets.price_if_buy.mean_correction_factor, 1.05)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('quantity_if_buy maps to the qte_if_buy strategy target', () => {
  const dir = stageWithStrategy(baseStrategy())
  try {
    resetStagedMeanCorrection(dir, ['purchase_probability', 'quantity_if_buy'])
    const strategy = readStrategy(dir)
    assert.equal(strategy.targets.qte_if_buy.mean_correction_factor, 1)
    assert.equal(strategy.targets.ca_if_buy.mean_correction_factor, 1.24)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a purchase-only feedback candidate leaves the strategy file untouched', () => {
  const dir = stageWithStrategy(baseStrategy())
  try {
    const before = fs.readFileSync(path.join(dir, 'model_strategy.json'), 'utf8')
    assert.equal(resetStagedMeanCorrection(dir, ['purchase_probability']), false)
    assert.equal(fs.readFileSync(path.join(dir, 'model_strategy.json'), 'utf8'), before)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { LAYERS } from '../app/components/SnowLayer'

const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8')
const component = readFileSync(new URL('../app/components/SnowLayer.tsx', import.meta.url), 'utf8')

test('снег остаётся двухслойным с разной глубиной и скоростью', () => {
  assert.equal(LAYERS.length, 2)
  assert.deepEqual(LAYERS.map((layer) => layer.size), [560, 380])
  assert.deepEqual(LAYERS.map((layer) => layer.duration), ['28s', '19s'])
  assert.ok(LAYERS.every((layer) => layer.dot > 0 && layer.opacity > 0))
})

test('снег не держит постоянный will-change и не использует JS-таймеры', () => {
  const layerBlock = /\.snow__layer\s*\{[\s\S]*?\}/.exec(css)?.[0] ?? ''
  assert.ok(layerBlock.length > 0)
  assert.ok(!layerBlock.includes('will-change: transform'))
  assert.ok(!/requestAnimationFrame|setInterval|setTimeout/.test(component))
})

test('reduced-motion отключает анимацию снега', () => {
  const reduced = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.snow__layer\s*\{[\s\S]*?\}/.exec(css)?.[0] ?? ''
  assert.match(reduced, /animation:\s*none/)
})

test('отдельный третий слой удалён из разметки и CSS', () => {
  assert.ok(!component.includes('snow__layer--third'))
  assert.ok(!css.includes('snow__layer--third'))
})

test('слой снега не перехватывает указатель и не влияет на раскладку', () => {
  const snowBlock = /\.snow\s*\{[\s\S]*?\}/.exec(css)?.[0] ?? ''
  assert.match(snowBlock, /position:\s*fixed/)
  assert.match(snowBlock, /pointer-events:\s*none/)
  assert.match(snowBlock, /overflow:\s*hidden/)
})

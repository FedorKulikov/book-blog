import { createHash } from 'node:crypto'

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left, character => character.codePointAt(0) ?? 0)
  const b = Array.from(right, character => character.codePointAt(0) ?? 0)
  const length = Math.min(a.length, b.length)

  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }

  return a.length - b.length
}

function serialize(value: unknown, seen: WeakSet<object>, depth: number): string {
  if (depth > 32) throw new TypeError('JSON nesting limit exceeded')

  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'

  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
      throw new TypeError('Only safe integer JSON numbers are allowed')
    }
    return String(value)
  }

  if (typeof value !== 'object') {
    throw new TypeError('Value is not JSON-compatible')
  }

  if (seen.has(value)) throw new TypeError('Circular JSON value')
  seen.add(value)

  try {
    if (Array.isArray(value)) {
      const items: string[] = []
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
          throw new TypeError('Sparse arrays are not allowed')
        }
        items.push(serialize(value[index], seen, depth + 1))
      }
      return '[' + items.join(',') + ']'
    }

    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Only plain JSON objects are allowed')
    }

    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.some(key => typeof key !== 'string')) {
      throw new TypeError('Symbol keys are not allowed')
    }

    const keys = (ownKeys as string[]).sort(compareCodePoints)
    const fields = keys.map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
        throw new TypeError('Only enumerable data properties are allowed')
      }
      return JSON.stringify(key) + ':' + serialize(descriptor.value, seen, depth + 1)
    })

    return '{' + fields.join(',') + '}'
  } finally {
    seen.delete(value)
  }
}

export function canonicalizeJson(value: unknown): string {
  return serialize(value, new WeakSet<object>(), 0)
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

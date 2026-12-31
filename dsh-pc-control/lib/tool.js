/**
 * Tool and configuration descriptors that need no in-box imports.
 *
 * DSH accepts a plain {@link https://… ToolDefinition} object: the registry only
 * checks that `output` carries a `schema` and a `render` function. Keeping the
 * descriptors local means the package loads from a linked checkout as well as
 * from a copy inside the profile, where `@deepseek-ai/*` would resolve only in
 * the latter case.
 *
 * @module dsh-pc-control/lib/tool
 */

/**
 * Compile one author-side value spec into a JSON Schema node.
 *
 * The author DSL uses `{ type: 'json' }` for unconstrained JSON; the wire
 * subset has no `json` type, so that node becomes annotation-only `{}`.
 *
 * @param field - author-side field spec.
 * @returns JSON Schema node.
 */
function compileValue(field) {
  const node = {}
  if (field.type !== undefined && field.type !== 'json') node.type = field.type
  if (field.enum !== undefined) node.enum = field.enum.slice()
  if (field.description !== undefined) node.description = field.description
  if (field.title !== undefined) node.title = field.title
  if (field.default !== undefined) node.default = field.default
  if (field.items !== undefined) node.items = compileValue(field.items)
  if (field.properties !== undefined) {
    const properties = {}
    const required = []
    for (const [key, child] of Object.entries(field.properties)) {
      properties[key] = compileValue(child)
      if (child.required === true) required.push(key)
    }
    node.type = 'object'
    node.properties = properties
    if (required.length > 0) node.required = required
    node.additionalProperties = field.additionalProperties === true
  }
  if (field.oneOf !== undefined) node.oneOf = field.oneOf.map(compileValue)
  return node
}

/**
 * Build a tool definition the DSH tool registry accepts.
 *
 * @param spec - tool spec with a per-parameter author map.
 * @returns Tool definition object.
 */
export function toolSpec(spec) {
  const properties = {}
  const required = []
  for (const [key, field] of Object.entries(spec.parameters ?? {})) {
    properties[key] = compileValue(field)
    if (field.required === true) required.push(key)
  }
  const definition = {
    name: spec.name,
    description: spec.description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    output: {
      ...spec.output,
      schema: compileValue(spec.output.schema),
    },
    execute: spec.execute,
  }
  if (spec.timeoutMs !== undefined) definition.timeoutMs = spec.timeoutMs
  if (spec.isConcurrencySafe !== undefined) definition.isConcurrencySafe = spec.isConcurrencySafe
  return definition
}

/**
 * Build a configuration contract cordis can validate and the settings page can
 * describe. The shape mirrors what schemastery serializes, so the host can
 * rebuild a form schema from `toJSON()`.
 *
 * @param fields - field name to `{type, description, default, min, max}`.
 * @returns Config contract with a `~standard` validator and `toJSON`.
 */
export function configSpec(fields) {
  const dict = {}
  for (const [key, field] of Object.entries(fields)) {
    dict[key] = {
      type: field.type,
      meta: {
        ...(field.description === undefined ? {} : { description: field.description }),
        ...(field.default === undefined ? {} : { default: field.default }),
        ...(field.min === undefined ? {} : { min: field.min }),
        ...(field.max === undefined ? {} : { max: field.max }),
        ...(field.enum === undefined ? {} : { enum: field.enum.slice() }),
      },
    }
  }

  const schema = {
    type: 'object',
    meta: {},
    dict,
    // The host only renders a configuration form for schemas carrying the
    // native Schemastery graph protocol; the fields above already match it.
    [Symbol.for('schemastery')]: true,
    toJSON() {
      return { type: 'object', meta: {}, dict: JSON.parse(JSON.stringify(dict)) }
    },
    '~standard': {
      version: 1,
      vendor: 'dsh-pc-control',
      validate(value) {
        const source = value !== null && typeof value === 'object' ? value : {}
        const next = {}
        for (const [key, field] of Object.entries(fields)) {
          const raw = source[key] === undefined ? field.default : source[key]
          if (field.type === 'string') {
            if (typeof raw !== 'string') {
              return { issues: [{ message: `"${key}" must be text`, path: [key] }] }
            }
            if (Array.isArray(field.enum) && field.enum.length > 0 && !field.enum.includes(raw)) {
              return { issues: [{ message: `"${key}" must be one of ${field.enum.join(', ')}`, path: [key] }] }
            }
            next[key] = raw
            continue
          }
          if (typeof raw !== 'number' || !Number.isFinite(raw)) {
            return { issues: [{ message: `"${key}" must be a number`, path: [key] }] }
          }
          const rounded = Math.round(raw)
          const min = field.min === undefined ? -Infinity : field.min
          const max = field.max === undefined ? Infinity : field.max
          next[key] = Math.min(max, Math.max(min, rounded))
        }
        return { value: next }
      },
    },
  }
  return schema
}

import * as ts from 'typescript'
import type { LinkCode } from '../../../shared/graph'
import {
  fixedText,
  jsxText,
  optionsOf,
  placed,
  UNDEFINED,
  UNKNOWN,
  type Env,
  type ObjectValue,
  type Reader,
  type Value
} from '../../graph/values'

export type Label = { text: string; from: LinkCode['labelFrom'] }

/** How the code that is being read comes to run. */
export type Context = {
  /** Whether a click or another action of the user started it, so not only the page that opens. */
  isStarted: boolean
  /** What the user clicked. */
  label: Label
  /** The submit action of a form. */
  action: ts.Node | null
}

export type JsxTag = ts.JsxOpeningLikeElement

export const NO_LABEL: Label = { text: '', from: 'none' }
/** Code that runs because a page is shown. */
export const SHOWN: Context = { isStarted: false, label: NO_LABEL, action: null }
/** The events of what the user clicks. The text of the element says what that is. */
const CLICKS = /^on(Click|DoubleClick|Press|Select|MouseDown|MouseUp|PointerDown|PointerUp)$/
/** Elements that stand inside a line of text, so no gap belongs around them. */
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'code', 'em', 'i', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'u'])

/** Reads JSX: what an element is, what it gets, what the user clicks and how the functions in it come to run. */
export function createElements(reader: Reader) {
  /** How the function in an attribute comes to run. */
  function contextOf(name: string, tag: JsxTag, element: ts.JsxElement | null, env: Env): Context {
    const isForm = tagOptions(tag, env).some(
      (option) => fixedText(option) === 'form' || (option.is === 'package' && option.name === 'next/form#default')
    )
    if (isForm && (name === 'action' || name === 'onSubmit')) {
      return { isStarted: true, label: element ? submitLabel(element, env) : NO_LABEL, action: tag }
    }
    if (name === 'formAction') {
      return { isStarted: true, label: labelOf(tag, env), action: tag }
    }
    if (!isHandler(name)) {
      return SHOWN
    }
    return { isStarted: true, label: CLICKS.test(name) ? labelOf(tag, env) : NO_LABEL, action: null }
  }

  function tagOptions(tag: JsxTag, env: Env): Value[] {
    const name = tag.tagName
    if (ts.isJsxNamespacedName(name)) {
      return [UNKNOWN]
    }
    return ts.isIdentifier(name) && /^[a-z]/.test(name.text)
      ? [{ is: 'text', parts: [name.text] }]
      : optionsOf(reader.evaluate(name, env))
  }

  function attributesOf(tag: JsxTag, env: Env): ObjectValue {
    const props = new Map<string, Value>()
    let isOpen = false
    for (const attribute of tag.attributes.properties) {
      if (ts.isJsxSpreadAttribute(attribute)) {
        isOpen = reader.spread(props, reader.evaluate(attribute.expression, env)) || isOpen
        continue
      }
      const { initializer } = attribute
      const name = attribute.name.getText()
      if (!initializer) {
        props.set(name, { is: 'plain', value: true })
      } else if (ts.isStringLiteral(initializer)) {
        props.set(name, { is: 'text', parts: [jsxText(initializer.text)], at: attribute })
      } else {
        const inner = ts.isJsxExpression(initializer) ? initializer.expression : initializer
        const value = inner ? reader.evaluate(inner, env) : UNDEFINED
        props.set(name, placed(value, attribute))
      }
    }
    return { is: 'object', props, isOpen }
  }

  function withChildren(attributes: ObjectValue, element: ts.JsxElement, env: Env): ObjectValue {
    const children = element.children.filter((child) => !ts.isJsxText(child) || jsxText(child.text) !== '')
    if (children.length === 0) {
      return attributes
    }
    const [only] = children
    const single =
      children.length === 1 && only && ts.isJsxExpression(only) && only.expression
        ? reader.evaluate(only.expression, env)
        : null
    const value: Value =
      single?.is === 'function' ? single : { is: 'jsx', node: element, env, isInside: true }
    return { ...attributes, props: new Map([...attributes.props, ['children', value]]) }
  }

  /** What the user clicks: the text, else the accessible name, else "a row". */
  function labelOf(tag: JsxTag, env: Env): Label {
    const text = nameOf(tag, env)
    if (text !== null) {
      return { text, from: 'code' }
    }
    return isRow(tag, env) ? { text: 'a row', from: 'row' } : NO_LABEL
  }

  function nameOf(tag: JsxTag, env: Env): string | null {
    const { props } = attributesOf(tag, env)
    const element = ts.isJsxOpeningElement(tag) ? tag.parent : null
    const inside = element ? textOfChildren(element.children, env) : textOf(props.get('children') ?? UNDEFINED)
    const tagName = tag.tagName.getText()
    const value = tagName === 'input' ? props.get('value') : undefined
    const image = (): string | null => {
      const images = element ? imagesIn(element) : []
      const [only] = images
      return images.length === 1 && only ? fixedText(attributesOf(only, env).props.get('alt')) : null
    }
    for (const text of [inside, fixedText(value), fixedText(props.get('aria-label')), fixedText(props.get('title')), image()]) {
      const clean = text?.replace(/\s+/g, ' ').trim()
      if (clean) {
        return clean
      }
    }
    return null
  }

  /** The text that a value shows. Null when a part of it is only known when the app runs. */
  function textOf(value: Value): string | null {
    switch (value.is) {
      case 'text':
        return fixedText(value)
      case 'plain':
        return typeof value.value === 'number' ? String(value.value) : ''
      case 'list':
        return joined(value.items.map(textOf))
      case 'either': {
        const texts = new Set(value.options.map(textOf))
        return texts.size === 1 ? ([...texts][0] ?? null) : null
      }
      case 'jsx':
        return textOfNode(value.node, value.env)
      default:
        return null
    }
  }

  function textOfNode(node: ts.Node, env: Env): string | null {
    if (ts.isJsxText(node)) {
      return jsxText(node.text)
    }
    if (ts.isJsxExpression(node)) {
      return node.expression ? textOf(reader.evaluate(node.expression, env)) : ''
    }
    if (ts.isJsxFragment(node)) {
      return textOfChildren(node.children, env)
    }
    if (!ts.isJsxElement(node)) {
      return ''
    }
    const name = node.openingElement.tagName.getText()
    return name === 'svg' ? '' : textOfChildren(node.children, env)
  }

  function textOfChildren(children: readonly ts.JsxChild[], env: Env): string | null {
    return joined(
      children.map((child) => {
        const text = textOfNode(child, env)
        const tag = ts.isJsxElement(child) ? child.openingElement.tagName.getText() : null
        return text && tag !== null && !INLINE.has(tag) ? ` ${text} ` : text
      })
    )
  }

  /** The label of the only button that sends a form. */
  function submitLabel(form: ts.JsxElement, env: Env): Label {
    const buttons = tagsIn(form).filter((tag) => {
      const { props } = attributesOf(tag, env)
      const name = tag.tagName.getText()
      const type = props.get('type')
      const isSubmit = fixedText(type) === 'submit' || (name === 'button' && type === undefined)
      return isSubmit && !props.has('formAction')
    })
    const [only] = buttons
    const text = buttons.length === 1 && only ? nameOf(only, env) : null
    return text === null ? NO_LABEL : { text, from: 'code' }
  }

  function isRepeated(tag: JsxTag, env: Env): boolean {
    return env.isRepeated && isResult(ts.isJsxOpeningElement(tag) ? tag.parent : tag, env.node)
  }

  /** Whether the element is a repeated table row or list item, or stands directly in or around one. */
  function isRow(tag: JsxTag, env: Env): boolean {
    const isOne = (item: JsxTag): boolean =>
      /^(li|tr)$/.test(item.tagName.getText()) && isRepeated(item, env)
    const element = ts.isJsxOpeningElement(tag) ? tag.parent : tag
    const around = elementAround(element)
    if (isOne(tag) || (around && isOne(around.openingElement))) {
      return true
    }
    if (!ts.isJsxElement(element) || !isRepeated(tag, env)) {
      return false
    }
    const children = element.children.filter((child) => !ts.isJsxText(child) || jsxText(child.text) !== '')
    const [only] = children
    return children.length === 1 && !!only && ts.isJsxElement(only) && /^(li|tr)$/.test(only.openingElement.tagName.getText())
  }

  return { contextOf, tagOptions, attributesOf, withChildren, labelOf, isRepeated }
}

/** The name of a function, or of the constant that it is given to, also through a call such as `memo`. */
export function nameOfFunction(node: ts.Node): string {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
    return node.name.text
  }
  let { parent } = node
  while (ts.isCallExpression(parent) || ts.isParenthesizedExpression(parent)) {
    parent = parent.parent
  }
  return ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : ''
}

/**
 * The name of a function in an object that is a constant of a file, such as `getAll` in `const bikeApi = { getAll: … }`.
 * A call can wrap the function, as in `getAll: cache(async () => …)`. Objects in lists and in calls are not meant, because
 * their functions are options for other code.
 */
export function nameInObject(node: ts.Node): string {
  const isWrapped = (inner: ts.Node): boolean => ts.isCallExpression(inner.parent) && inner.parent.arguments[0] === inner
  let property = node
  while (ts.isParenthesizedExpression(property.parent) || ts.isAsExpression(property.parent) || isWrapped(property)) {
    property = property.parent
  }
  property = ts.isMethodDeclaration(property) ? property : property.parent
  if (!ts.isMethodDeclaration(property) && !ts.isPropertyAssignment(property)) {
    return ''
  }
  const { name } = property
  let around: ts.Node = property.parent
  while (
    ts.isObjectLiteralExpression(around) ||
    ts.isPropertyAssignment(around) ||
    ts.isParenthesizedExpression(around) ||
    ts.isAsExpression(around) ||
    ts.isSatisfiesExpression(around)
  ) {
    around = around.parent
  }
  const isOfFile = ts.isVariableDeclaration(around)
    ? ts.isVariableStatement(around.parent.parent) && ts.isSourceFile(around.parent.parent.parent)
    : ts.isExportAssignment(around)
  return isOfFile && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : ''
}

export function isHandler(name: string): boolean {
  return /^on[A-Z]/.test(name) || /^(action|\w+Action)$/.test(name)
}

/** Null when a part is not known. */
function joined(texts: ReadonlyArray<string | null>): string | null {
  return texts.includes(null) ? null : texts.join('')
}

/** All tags inside an element, also behind conditions and in lists. */
function tagsIn(element: ts.JsxElement): JsxTag[] {
  const found: JsxTag[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      found.push(node)
    }
    ts.forEachChild(node, visit)
  }
  element.children.forEach(visit)
  return found
}

function imagesIn(element: ts.JsxElement): JsxTag[] {
  return tagsIn(element).filter((tag) => /^(img|Image)$/.test(tag.tagName.getText()))
}

/** What stands around a node without adding an element: parentheses, conditions and fragments. */
function wrapperOf(node: ts.Node): ts.Node | null {
  const { parent } = node
  const isPlain =
    ts.isParenthesizedExpression(parent) ||
    ts.isJsxExpression(parent) ||
    ts.isJsxFragment(parent) ||
    (ts.isConditionalExpression(parent) && parent.condition !== node) ||
    (ts.isBinaryExpression(parent) && parent.right === node) ||
    (ts.isJsxElement(parent) && /^(React\.)?Fragment$/.test(parent.openingElement.tagName.getText()))
  return isPlain ? parent : null
}

function elementAround(node: ts.Node): ts.JsxElement | null {
  let current = node
  for (let next = wrapperOf(current); next; next = wrapperOf(current)) {
    current = next
  }
  return ts.isJsxElement(current.parent) ? current.parent : null
}

/** Whether a function gives back this element itself. */
function isResult(element: ts.Node, fn: ts.Node): boolean {
  let current = element
  for (let next = wrapperOf(current); next; next = wrapperOf(current)) {
    current = next
  }
  const { parent } = current
  if (ts.isArrowFunction(parent)) {
    return parent === fn
  }
  if (!ts.isReturnStatement(parent)) {
    return false
  }
  let around: ts.Node = parent
  while (!ts.isFunctionLike(around) && !ts.isSourceFile(around)) {
    around = around.parent
  }
  return around === fn
}

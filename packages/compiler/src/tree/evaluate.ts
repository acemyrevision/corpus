import type { ContentTreeElement } from "@acemyrevision/corpus-contracts/tree";
import { stringify as commas } from "comma-separated-tokens";
import { find, hastToReact, html, type Schema, svg } from "property-information";
import { stringify as spaces } from "space-separated-tokens";
import styleToJs from "style-to-js";
import {
  ExecutablePolicyError,
  FORBIDDEN_INTRINSIC_ELEMENTS,
  FORBIDDEN_PROPERTIES,
  isDangerousJsxAttribute,
  UnsupportedComponentError,
} from "../policy";
import {
  type ComponentPlaceholder,
  createComponentRegistry,
  isComponentName,
  TREE_FRAGMENT,
  TreeCall,
} from "./runtime";
import { serializeContentTree, type TreeSite } from "./serialize";

export const MAX_CAUSE_MESSAGE_LENGTH = 512;

export class ContentTreeEvaluationError extends Error {
  readonly contentKey: string;
  readonly sourcePath?: string;
  readonly causeMessage?: string;

  constructor(input: {
    readonly cause: unknown;
    readonly causeMessage?: string;
    readonly contentKey: string;
    readonly message: string;
    readonly sourcePath?: string;
  }) {
    super(
      `${input.message} [${input.contentKey}]${
        input.causeMessage ? `: ${input.causeMessage}` : ""
      }`
    );
    this.name = "ContentTreeEvaluationError";
    this.contentKey = input.contentKey;
    this.sourcePath = input.sourcePath;
    this.causeMessage = input.causeMessage;
  }
}

function causeMessageOf(cause: unknown): string | undefined {
  if (cause instanceof Error) {
    return cause.message.slice(0, MAX_CAUSE_MESSAGE_LENGTH);
  }
  if (typeof cause === "string") {
    return cause.slice(0, MAX_CAUSE_MESSAGE_LENGTH);
  }
  return undefined;
}

const own = Object.prototype.hasOwnProperty;

/** Matches HTML ASCII whitespace (`hast-util-whitespace`). */
const ASCII_WHITESPACE_ONLY = /^[ \t\n\f\r]*$/;

/** Table elements whose raw `\n` text nodes are stripped (matches `hast-util-to-estree`). */
const TABLE_ELEMENTS = new Set(["table", "tbody", "thead", "tfoot", "tr"]);
const TABLE_CELL_ELEMENTS = new Set(["td", "th"]);

interface EvalContext {
  readonly components: ReadonlyMap<string, ComponentPlaceholder>;
  readonly site: TreeSite;
  schema: Schema;
}

function failEval(
  ctx: EvalContext,
  message: string,
  cause: unknown = null
): never {
  throw new ContentTreeEvaluationError({
    cause,
    causeMessage: causeMessageOf(cause),
    contentKey: ctx.site.contentKey,
    message,
    sourcePath: ctx.site.sourcePath,
  });
}

function defineOwnProp(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Cleans JSXText whitespace identically to standard JSX transforms
 * (used only when inline JSX elements appear inside `{...}` expressions).
 */
function cleanJsxText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  let lastNonEmptyLine = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/[^ \t]/.test(lines[i] ?? "")) {
      lastNonEmptyLine = i;
    }
  }
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i] ?? "";
    const isFirstLine = i === 0;
    const isLastLine = i === lines.length - 1;
    const isLastNonEmptyLine = i === lastNonEmptyLine;
    line = line.replace(/\t/g, " ");
    if (!isFirstLine) {
      line = line.replace(/^[ ]+/, "");
    }
    if (!isLastLine) {
      line = line.replace(/[ ]+$/, "");
    }
    if (line) {
      if (!isLastNonEmptyLine) {
        line += " ";
      }
      out += line;
    }
  }
  return out;
}

function resolveJsxElementType(name: string | null, ctx: EvalContext): unknown {
  if (name === null) {
    return TREE_FRAGMENT;
  }
  if (isComponentName(name)) {
    const ref = ctx.components.get(name);
    if (!ref) {
      throw new UnsupportedComponentError(name, ctx.site.sourcePath);
    }
    return ref;
  }
  if (FORBIDDEN_INTRINSIC_ELEMENTS.has(name.toLowerCase())) {
    throw new ExecutablePolicyError(
      "dangerous-jsx-element",
      name,
      ctx.site.sourcePath
    );
  }
  return name;
}

function attachChildren(
  props: Record<string, unknown>,
  children: unknown[]
): void {
  if (children.length === 1) {
    defineOwnProp(props, "children", children[0]);
  } else if (children.length > 1) {
    defineOwnProp(props, "children", children);
  }
}

/**
 * Pure-AST static ESTree expression evaluator.
 * Strictly decodes static JSON literals, plain objects/arrays, unary numeric/boolean
 * operators, and static JSX elements/fragments — NEVER calls `eval` or `new Function`.
 */
function evaluateEstreeExpression(expr: any, ctx: EvalContext): unknown {
  if (!expr || typeof expr !== "object") {
    failEval(ctx, "Missing ESTree expression.");
  }

  switch (expr.type) {
    case "Literal": {
      if (expr.regex) {
        failEval(ctx, "RegExp literals are forbidden in authored MDX.");
      }
      if (expr.bigint !== undefined) {
        failEval(ctx, "BigInt literals are forbidden in authored MDX.");
      }
      return expr.value;
    }

    case "Identifier": {
      if (expr.name === "undefined") return undefined;
      if (expr.name === "NaN") return Number.NaN;
      if (expr.name === "Infinity") return Number.POSITIVE_INFINITY;
      failEval(
        ctx,
        `Dynamic identifier '${String(expr.name)}' is forbidden in authored MDX expressions.`
      );
    }

    case "TemplateLiteral": {
      if (Array.isArray(expr.expressions) && expr.expressions.length === 0) {
        return expr.quasis?.[0]?.value?.cooked ?? "";
      }
      failEval(
        ctx,
        "Dynamic template literal interpolations are forbidden in authored MDX."
      );
    }

    case "UnaryExpression": {
      if (expr.operator === "-" || expr.operator === "+") {
        const inner = evaluateEstreeExpression(expr.argument, ctx);
        if (typeof inner !== "number") {
          failEval(
            ctx,
            `Unary '${expr.operator}' operator must apply to a numeric literal.`
          );
        }
        return expr.operator === "-" ? -inner : +inner;
      }
      if (expr.operator === "!") {
        const inner = evaluateEstreeExpression(expr.argument, ctx);
        if (
          inner === null ||
          inner === undefined ||
          typeof inner === "boolean" ||
          typeof inner === "number" ||
          typeof inner === "string"
        ) {
          return !inner;
        }
        failEval(ctx, "Unary '!' operator must apply to a primitive literal.");
      }
      if (expr.operator === "void" && expr.argument?.type === "Literal") {
        return undefined;
      }
      failEval(
        ctx,
        `Unsupported unary operator '${String(expr.operator)}' in authored MDX.`
      );
    }

    case "ArrayExpression": {
      const elements: any[] = Array.isArray(expr.elements) ? expr.elements : [];
      const arr = new Array(elements.length);
      for (let i = 0; i < elements.length; i++) {
        const el = elements[i];
        if (el === null) {
          // Preserve sparse hole so serializeContentTree rejects it with `not-json`.
          continue;
        }
        if (el.type === "SpreadElement") {
          failEval(ctx, "Spread elements are forbidden in authored MDX arrays.");
        }
        arr[i] = evaluateEstreeExpression(el, ctx);
      }
      return arr;
    }

    case "ObjectExpression": {
      const obj: Record<string, unknown> = {};
      const properties: any[] = Array.isArray(expr.properties)
        ? expr.properties
        : [];
      for (const prop of properties) {
        if (prop.type === "SpreadElement") {
          failEval(ctx, "Spread properties are forbidden in authored MDX objects.");
        }
        if (
          prop.type !== "Property" ||
          prop.method ||
          prop.shorthand ||
          prop.kind !== "init"
        ) {
          failEval(
            ctx,
            "Methods, getters/setters, and shorthand properties are forbidden in authored MDX objects."
          );
        }

        let key: string | null = null;
        if (prop.computed) {
          if (
            prop.key?.type === "Literal" &&
            (typeof prop.key.value === "string" ||
              (typeof prop.key.value === "number" &&
                Number.isFinite(prop.key.value)))
          ) {
            key = String(prop.key.value);
          } else {
            throw new ExecutablePolicyError(
              "dynamic-computed-property",
              undefined,
              ctx.site.sourcePath
            );
          }
        } else if (prop.key?.type === "Identifier") {
          key = prop.key.name;
        } else if (
          prop.key?.type === "Literal" &&
          (typeof prop.key.value === "string" ||
            typeof prop.key.value === "number")
        ) {
          key = String(prop.key.value);
        }

        if (key === null) {
          failEval(ctx, "Unsupported object property key in authored MDX.");
        }
        if (FORBIDDEN_PROPERTIES.has(key)) {
          throw new ExecutablePolicyError(
            "prototype-escape",
            key,
            ctx.site.sourcePath
          );
        }
        defineOwnProp(obj, key, evaluateEstreeExpression(prop.value, ctx));
      }
      return obj;
    }

    case "JSXElement": {
      const opening = expr.openingElement;
      if (opening?.name?.type !== "JSXIdentifier") {
        failEval(
          ctx,
          "Namespaced or member JSX element names are forbidden in authored MDX."
        );
      }
      const tagName = String(opening.name.name);
      const type = resolveJsxElementType(tagName, ctx);
      const props: Record<string, unknown> = {};

      for (const attr of opening.attributes ?? []) {
        if (attr.type !== "JSXAttribute") {
          failEval(
            ctx,
            "JSX spread attributes are forbidden in authored MDX."
          );
        }
        if (attr.name?.type !== "JSXIdentifier") {
          failEval(
            ctx,
            "Namespaced JSX attributes are forbidden in authored MDX."
          );
        }
        const attrName = String(attr.name.name);
        if (FORBIDDEN_PROPERTIES.has(attrName)) {
          throw new ExecutablePolicyError(
            "prototype-escape",
            attrName,
            ctx.site.sourcePath
          );
        }

        let attrValue: unknown;
        if (attr.value === null || attr.value === undefined) {
          attrValue = true;
        } else if (attr.value.type === "Literal") {
          attrValue = attr.value.value;
        } else if (attr.value.type === "JSXExpressionContainer") {
          if (attr.value.expression?.type === "JSXEmptyExpression") {
            failEval(
              ctx,
              `Empty expression for JSX attribute '${attrName}'.`
            );
          }
          attrValue = evaluateEstreeExpression(attr.value.expression, ctx);
        } else {
          attrValue = evaluateEstreeExpression(attr.value, ctx);
        }

        if (
          attrName === "dangerouslySetInnerHTML" ||
          isDangerousJsxAttribute(attrName, attrValue)
        ) {
          throw new ExecutablePolicyError(
            "dangerous-jsx-attribute",
            attrName,
            ctx.site.sourcePath
          );
        }
        defineOwnProp(props, attrName, attrValue);
      }

      const children: unknown[] = [];
      for (const child of expr.children ?? []) {
        if (child.type === "JSXText") {
          const cleaned = cleanJsxText(String(child.value ?? ""));
          if (cleaned.length > 0) {
            children.push(cleaned);
          }
        } else if (child.type === "JSXExpressionContainer") {
          if (child.expression?.type !== "JSXEmptyExpression") {
            children.push(evaluateEstreeExpression(child.expression, ctx));
          }
        } else if (
          child.type === "JSXElement" ||
          child.type === "JSXFragment"
        ) {
          children.push(evaluateEstreeExpression(child, ctx));
        } else {
          failEval(
            ctx,
            `Unsupported JSX child node '${String(child.type)}' in authored MDX.`
          );
        }
      }

      attachChildren(props, children);
      return new TreeCall(type, props);
    }

    case "JSXFragment": {
      const props: Record<string, unknown> = {};
      const children: unknown[] = [];
      for (const child of expr.children ?? []) {
        if (child.type === "JSXText") {
          const cleaned = cleanJsxText(String(child.value ?? ""));
          if (cleaned.length > 0) {
            children.push(cleaned);
          }
        } else if (child.type === "JSXExpressionContainer") {
          if (child.expression?.type !== "JSXEmptyExpression") {
            children.push(evaluateEstreeExpression(child.expression, ctx));
          }
        } else if (
          child.type === "JSXElement" ||
          child.type === "JSXFragment"
        ) {
          children.push(evaluateEstreeExpression(child, ctx));
        } else {
          failEval(
            ctx,
            `Unsupported JSX fragment child '${String(child.type)}'.`
          );
        }
      }
      attachChildren(props, children);
      return new TreeCall(TREE_FRAGMENT, props);
    }

    case "JSXEmptyExpression": {
      return undefined;
    }

    case "ParenthesizedExpression": {
      return evaluateEstreeExpression(expr.expression, ctx);
    }

    default: {
      failEval(
        ctx,
        `Dynamic or unsupported ESTree expression '${String(expr.type)}' is forbidden in authored MDX.`
      );
    }
  }
}

function parseStyleAttribute(
  value: string,
  tagName: string,
  ctx: EvalContext
): Record<string, string> {
  try {
    return styleToJs(value, { reactCompat: true }) as Record<string, string>;
  } catch (cause) {
    failEval(ctx, `Could not parse 'style' attribute on '${tagName}'.`, cause);
  }
}

function evaluateHastElement(node: any, ctx: EvalContext): TreeCall {
  const parentSchema = ctx.schema;
  const tagName = String(node.tagName);

  if (parentSchema.space === "html" && tagName.toLowerCase() === "svg") {
    ctx.schema = svg;
  }

  try {
    const children = evaluateHastChildren(node, ctx);
    const properties: Record<string, unknown> = node.properties || {};
    const props: Record<string, unknown> = {};
    let alignValue: string | undefined;

    for (const rawProp in properties) {
      if (!own.call(properties, rawProp)) continue;
      let value = properties[rawProp];
      const info = find(ctx.schema, rawProp);

      if (
        value === null ||
        value === undefined ||
        value === false ||
        (typeof value === "number" && Number.isNaN(value)) ||
        (!value && info.boolean)
      ) {
        continue;
      }

      const propName = info.space
        ? hastToReact[info.property] || info.property
        : info.attribute;

      if (Array.isArray(value)) {
        value = info.commaSeparated ? commas(value) : spaces(value);
      }

      if (propName === "style") {
        const rawStyle =
          typeof value === "object" && value !== null
            ? (value as Record<string, unknown>)
            : parseStyleAttribute(String(value), tagName, ctx);
        const styleObj: Record<string, string> = {};
        for (const cssKey in rawStyle) {
          if (own.call(rawStyle, cssKey)) {
            defineOwnProp(styleObj, cssKey, String(rawStyle[cssKey]));
          }
        }
        defineOwnProp(props, "style", styleObj);
      } else if (value === true) {
        defineOwnProp(props, propName, true);
      } else if (TABLE_CELL_ELEMENTS.has(tagName) && propName === "align") {
        alignValue = String(value);
      } else {
        defineOwnProp(props, propName, String(value));
      }
    }

    if (alignValue !== undefined) {
      const existingStyle = props.style as Record<string, string> | undefined;
      if (existingStyle) {
        defineOwnProp(existingStyle, "textAlign", alignValue);
      } else {
        const styleObj: Record<string, string> = {};
        defineOwnProp(styleObj, "textAlign", alignValue);
        defineOwnProp(props, "style", styleObj);
      }
    }

    attachChildren(props, children);
    return new TreeCall(tagName, props);
  } finally {
    ctx.schema = parentSchema;
  }
}

function evaluateMdxJsxElement(node: any, ctx: EvalContext): TreeCall {
  const parentSchema = ctx.schema;
  const nodeName: string | null =
    typeof node.name === "string" ? node.name : null;

  if (
    nodeName !== null &&
    parentSchema.space === "html" &&
    nodeName.toLowerCase() === "svg"
  ) {
    ctx.schema = svg;
  }

  try {
    const type = resolveJsxElementType(nodeName, ctx);
    const children = evaluateHastChildren(node, ctx);
    const props: Record<string, unknown> = {};

    for (const attribute of node.attributes ?? []) {
      if (attribute.type === "mdxJsxAttribute") {
        const attrName = String(attribute.name);
        if (FORBIDDEN_PROPERTIES.has(attrName)) {
          throw new ExecutablePolicyError(
            "prototype-escape",
            attrName,
            ctx.site.sourcePath
          );
        }

        let attrValue: unknown;
        if (attribute.value === null || attribute.value === undefined) {
          attrValue = true;
        } else if (typeof attribute.value === "object") {
          const estree = attribute.value.data?.estree;
          if (
            !estree ||
            !Array.isArray(estree.body) ||
            estree.body.length !== 1 ||
            estree.body[0]?.type !== "ExpressionStatement"
          ) {
            failEval(
              ctx,
              `Invalid or empty expression for JSX attribute '${attrName}'.`
            );
          }
          attrValue = evaluateEstreeExpression(estree.body[0].expression, ctx);
        } else {
          attrValue = String(attribute.value);
        }

        if (
          attrName === "dangerouslySetInnerHTML" ||
          isDangerousJsxAttribute(attrName, attrValue)
        ) {
          throw new ExecutablePolicyError(
            "dangerous-jsx-attribute",
            attrName,
            ctx.site.sourcePath
          );
        }

        defineOwnProp(props, attrName, attrValue);
      } else {
        failEval(
          ctx,
          "JSX expression spread attributes are forbidden in authored MDX."
        );
      }
    }

    attachChildren(props, children);
    return new TreeCall(type, props);
  } finally {
    ctx.schema = parentSchema;
  }
}

function evaluateMdxExpression(node: any, ctx: EvalContext): unknown {
  const estree = node.data?.estree;
  if (!estree || !Array.isArray(estree.body)) {
    failEval(ctx, "Missing ESTree program for MDX expression.");
  }
  if (estree.body.length === 0) {
    // Empty comment expressions like `{/* comment */}` produce no child.
    return undefined;
  }
  if (
    estree.body.length !== 1 ||
    estree.body[0]?.type !== "ExpressionStatement"
  ) {
    failEval(
      ctx,
      "MDX expressions must contain a single static expression statement."
    );
  }
  return evaluateEstreeExpression(estree.body[0].expression, ctx);
}

function evaluateHastNode(node: any, ctx: EvalContext): unknown {
  if (!node || typeof node !== "object") {
    failEval(ctx, "Encountered invalid HAST node.");
  }

  switch (node.type) {
    case "root": {
      const children = evaluateHastChildren(node, ctx);
      // Trim leading & trailing ASCII whitespace-only text nodes (exact match
      // with `hast-util-to-estree/lib/handlers/root.js`).
      const cleanChildren: unknown[] = [];
      let queue: unknown[] | undefined;
      for (const child of children) {
        if (typeof child === "string" && ASCII_WHITESPACE_ONLY.test(child)) {
          if (queue) {
            queue.push(child);
          }
        } else {
          if (queue) {
            cleanChildren.push(...queue);
          }
          cleanChildren.push(child);
          queue = [];
        }
      }
      const props: Record<string, unknown> = {};
      attachChildren(props, cleanChildren);
      return new TreeCall(TREE_FRAGMENT, props);
    }

    case "element":
      return evaluateHastElement(node, ctx);

    case "mdxJsxFlowElement":
    case "mdxJsxTextElement":
      return evaluateMdxJsxElement(node, ctx);

    case "mdxFlowExpression":
    case "mdxTextExpression":
      return evaluateMdxExpression(node, ctx);

    case "text": {
      const value = String(node.value ?? "");
      return value.length > 0 ? value : undefined;
    }

    case "comment":
      return undefined;

    default:
      failEval(ctx, `Unsupported HAST node type '${String(node.type)}'.`);
  }
}

function evaluateHastChildren(parent: any, ctx: EvalContext): unknown[] {
  const rawChildren: any[] = Array.isArray(parent.children)
    ? parent.children
    : [];
  const results: unknown[] = [];
  const ignoreLineBreak =
    ctx.schema.space === "html" &&
    parent.type === "element" &&
    TABLE_ELEMENTS.has(String(parent.tagName).toLowerCase());

  for (const child of rawChildren) {
    if (ignoreLineBreak && child.type === "text" && child.value === "\n") {
      continue;
    }
    const evaluated = evaluateHastNode(child, ctx);
    if (evaluated !== undefined) {
      results.push(evaluated);
    }
  }
  return results;
}

export interface EvaluateHastContentTreeInput {
  readonly hast: unknown;
  readonly componentNames: readonly string[];
  readonly contentKey: string;
  readonly sourcePath?: string;
}

/**
 * Pure-AST HAST + MDX-JSX evaluator that converts a parsed & policy-checked
 * HAST tree directly into a serialized `ContentTreeElement` without any
 * `eval()`, `new Function()`, or `@mdx-js/mdx` `runSync()` execution.
 */
export function evaluateContentTree(
  input: EvaluateHastContentTreeInput
): ContentTreeElement {
  const site: TreeSite = {
    contentKey: input.contentKey,
    sourcePath: input.sourcePath,
  };
  const ctx: EvalContext = {
    components: createComponentRegistry(input.componentNames),
    site,
    schema: html,
  };

  const root = evaluateHastNode(input.hast, ctx);
  if (!(root instanceof TreeCall)) {
    throw new ContentTreeEvaluationError({
      cause: root,
      contentKey: input.contentKey,
      message: "The compiled document body must return one element.",
      sourcePath: input.sourcePath,
    });
  }

  return serializeContentTree(root, site);
}

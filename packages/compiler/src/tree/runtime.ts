import { Array as Arr } from "effect";

/** Fragment identity used as the root or JSX fragment node in the content tree. */
export const TREE_FRAGMENT = Symbol("aksara.content-tree.fragment");

/** Renderer component name of each placeholder created for one tree evaluation. */
const COMPONENT_NAMES = new WeakMap<object, string>();

/** Capitalized JSX names are renderer components; lowercase names are intrinsic tags. */
const CAPITALIZED_NAME = /^[A-Z]/u;

/** Opaque data placeholder token representing an allowlisted renderer component. */
export interface ComponentPlaceholder {
  readonly componentName: string;
}

/** One evaluated JSX/HAST element node, kept as pure data until serialized. */
export class TreeCall {
  readonly type: unknown;
  readonly props: Readonly<Record<string, unknown>>;

  constructor(type: unknown, props: Readonly<Record<string, unknown>>) {
    this.type = type;
    this.props = props ?? {};
  }
}

/** Returns the renderer component name of a placeholder, or undefined for any other type. */
export function componentNameOf(type: unknown): string | undefined {
  return type !== null && (typeof type === "object" || typeof type === "function")
    ? COMPONENT_NAMES.get(type)
    : undefined;
}

/** Creates an immutable non-executable placeholder for an allowlisted renderer component. */
function createComponentReference(name: string): ComponentPlaceholder {
  const reference: ComponentPlaceholder = Object.freeze({
    componentName: name,
  });
  COMPONENT_NAMES.set(reference, name);
  return reference;
}

/** Checks whether a JSX name is a renderer component rather than an intrinsic tag. */
export function isComponentName(name: string): boolean {
  return CAPITALIZED_NAME.test(name);
}

/**
 * Creates a pure-data map of allowlisted capitalized renderer components.
 * Contains zero executable functions and never evaluates arbitrary JS.
 */
export function createComponentRegistry(
  componentNames: readonly string[]
): ReadonlyMap<string, ComponentPlaceholder> {
  const registry = new Map<string, ComponentPlaceholder>();
  for (const name of Arr.filter(componentNames, isComponentName)) {
    registry.set(name, createComponentReference(name));
  }
  return registry;
}

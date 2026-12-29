import { createHash } from "node:crypto";
import {
  AKSARA_COMPILER_VERSION,
  ALLOWED_COMPONENTS,
  type ArtifactPayload,
  type ArtifactPayloadBody,
  ArtifactPayloadSchema,
  type ContentHeading,
  type ContentTreeElement,
  canonicalizeArtifactPayloadBody,
  canonicalizeContentTree,
  computeArtifactHash,
  computeRendererManifestHash,
  computeSourceHash,
  contentTreeComponentNames,
  isComponentAllowed,
  type Locale,
  MAX_CANONICAL_PAYLOAD_BYTES,
  MAX_CONTENT_TREE_BYTES,
  MAX_PLAIN_TEXT_BYTES,
  MAX_RAW_MDX_BYTES,
  MDX_COMPILER_VERSION,
  type RendererDomain,
} from "@acemyrevision/corpus-contracts";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import {
  createPolicyPlugin,
  nodeToText,
  type PolicyExtractionResult,
  walkAst,
} from "./policy";
import { evaluateContentTree } from "./tree/evaluate";

const UTF8_ENCODER = new TextEncoder();

const MDX_PASS_THROUGH_NODE_TYPES = [
  "mdxFlowExpression",
  "mdxJsxFlowElement",
  "mdxJsxTextElement",
  "mdxTextExpression",
  "mdxjsEsm",
] as const;

const HTML_WHITESPACE_ONLY = /^[\t\n\f\r ]*$/;
const INTER_ELEMENT_WHITESPACE_ONLY = /^[\t\r\n ]+$/;

/**
 * Unravels paragraphs that contain only MDX JSX / expression nodes and
 * inter-element whitespace (matching `@mdx-js/mdx`'s `remarkMarkAndUnravel`),
 * promoting them to flow elements so block components are not wrapped in `<p>`.
 */
function remarkUnravelMdxParagraphs() {
  return (tree: any) => {
    visit(tree, (node: any, index: number | undefined, parent: any) => {
      if (!parent || typeof index !== "number" || node.type !== "paragraph") {
        return;
      }

      const children: any[] = Array.isArray(node.children) ? node.children : [];
      let all = true;
      let oneOrMore = false;

      for (const child of children) {
        if (
          child.type === "mdxJsxTextElement" ||
          child.type === "mdxTextExpression"
        ) {
          oneOrMore = true;
        } else if (
          child.type === "text" &&
          HTML_WHITESPACE_ONLY.test(String(child.value ?? ""))
        ) {
          // Inter-element whitespace
        } else {
          all = false;
          break;
        }
      }

      if (all && oneOrMore) {
        const newChildren: any[] = [];
        for (const child of children) {
          if (child.type === "mdxJsxTextElement") {
            child.type = "mdxJsxFlowElement";
          } else if (child.type === "mdxTextExpression") {
            child.type = "mdxFlowExpression";
          }
          if (
            child.type === "text" &&
            INTER_ELEMENT_WHITESPACE_ONLY.test(String(child.value ?? ""))
          ) {
            continue;
          }
          newChildren.push(child);
        }
        parent.children.splice(index, 1, ...newChildren);
        return index;
      }
    });
  };
}

export class ContentByteLimitExceededError extends Error {
  constructor(
    public readonly contentKey: string,
    public readonly field:
      | "rawMdx"
      | "contentTree"
      | "plainText"
      | "canonicalPayload",
    public readonly actualBytes: number,
    public readonly maxBytes: number
  ) {
    super(
      `ContentByteLimitExceededError: '${field}' for '${contentKey}' is ${actualBytes} bytes, exceeding ceiling of ${maxBytes} bytes.`
    );
    this.name = "ContentByteLimitExceededError";
  }
}

function enforceByteLimit(
  contentKey: string,
  field: "rawMdx" | "contentTree" | "plainText" | "canonicalPayload",
  value: string,
  maxBytes: number
): void {
  const actualBytes = UTF8_ENCODER.encode(value).byteLength;
  if (actualBytes > maxBytes) {
    throw new ContentByteLimitExceededError(
      contentKey,
      field,
      actualBytes,
      maxBytes
    );
  }
}

const TEXT_BLOCKS = new Set(["heading", "paragraph", "tableCell"]);
const PLAIN_TEXT_JSX_ATTRS = new Set(["term", "title", "alt"]);

function extractPlainTextPlugin(setPlainText: (text: string) => void) {
  return () => (tree: unknown) => {
    const lines: string[] = [];
    walkAst(
      tree,
      (node: {
        type?: string;
        name?: unknown;
        attributes?: Array<{
          type?: string;
          name?: unknown;
          value?: unknown;
        }>;
        children?: unknown[];
      }) => {
        if (!node || typeof node !== "object") return;
        if (node.type && TEXT_BLOCKS.has(node.type)) {
          const text = nodeToText(node).trim();
          if (text.length > 0) {
            lines.push(text);
          }
          return true;
        }
        if (
          (node.type === "mdxJsxFlowElement" ||
            node.type === "mdxJsxTextElement") &&
          typeof node.name === "string" &&
          isComponentAllowed(node.name) &&
          Array.isArray(node.attributes)
        ) {
          for (const attr of node.attributes) {
            if (
              attr?.type === "mdxJsxAttribute" &&
              typeof attr.name === "string" &&
              PLAIN_TEXT_JSX_ATTRS.has(attr.name) &&
              typeof attr.value === "string"
            ) {
              const trimmed = attr.value.trim();
              if (trimmed.length > 0) {
                lines.push(trimmed);
              }
            }
          }
        }
        return undefined;
      }
    );
    setPlainText(lines.join("\n"));
  };
}

export function computeCompilerConfigHash(
  rendererDomain: RendererDomain,
  allowedComponents: readonly string[] = ALLOWED_COMPONENTS
): string {
  const rendererHash = computeRendererManifestHash(allowedComponents);
  const configTuple = JSON.stringify({
    compilerVersion: AKSARA_COMPILER_VERSION,
    development: false,
    format: "content-tree",
    mdxCompilerVersion: MDX_COMPILER_VERSION,
    outputFormat: "pure-ast",
    plainText: "line-per-block",
    remarkGfm: true,
    remarkMath: true,
    rendererDomain,
    rendererHash,
  });
  return createHash("sha256").update(configTuple, "utf8").digest("hex");
}

export interface CompileMdxOptions {
  content: string;
  contentKey: string;
  locale: Locale;
  rendererDomain?: RendererDomain;
  filePath?: string;
  compiledAt?: number;
}

export interface CompiledContentResult {
  contentTree: ContentTreeElement;
  plainText: string;
  sourceHash: string;
  compilerConfigHash: string;
  artifactHash: string;
  headings: ContentHeading[];
  metadata: Record<string, unknown>;
  requiredComponents: string[];
  artifactPayload: ArtifactPayload;
}

/**
 * Compiles reviewed authored MDX under strict Aksara/Pustaka ADR 0001 policy
 * using a Pure-AST pipeline (remark -> policy -> remark-rehype -> static HAST/ESTree
 * content-tree evaluator) with ZERO `eval()` or `new Function()` execution.
 *
 * The resulting signed artifact payload contains NO executable JS (`compiledCode`).
 */
export async function compileMdxContent(
  options: CompileMdxOptions
): Promise<CompiledContentResult> {
  const {
    content,
    contentKey,
    locale,
    rendererDomain = "materials",
    filePath,
    compiledAt = Date.now(),
  } = options;

  enforceByteLimit(contentKey, "rawMdx", content, MAX_RAW_MDX_BYTES);

  const policyResult: PolicyExtractionResult = {
    metadata: {},
    hasMetadata: false,
    usedComponents: [],
    headings: [],
  };

  let plainText = "";
  const policyPlugin = createPolicyPlugin(policyResult, filePath);
  const plainTextPlugin = extractPlainTextPlugin((text) => {
    plainText = text;
  });

  const processor = unified()
    .use(remarkParse)
    .use(remarkMdx)
    .use(remarkUnravelMdxParagraphs)
    .use(remarkGfm)
    .use(remarkMath)
    .use(policyPlugin)
    .use(plainTextPlugin)
    .use(remarkRehype, {
      allowDangerousHtml: true,
      passThrough: [...MDX_PASS_THROUGH_NODE_TYPES],
    });

  const mdast = processor.parse(content);
  const hast = await processor.run(mdast);

  const contentTree = evaluateContentTree({
    hast,
    componentNames: ALLOWED_COMPONENTS,
    contentKey,
    sourcePath: filePath,
  });

  const canonicalTreeText = canonicalizeContentTree(contentTree);
  enforceByteLimit(
    contentKey,
    "contentTree",
    canonicalTreeText,
    MAX_CONTENT_TREE_BYTES
  );
  enforceByteLimit(contentKey, "plainText", plainText, MAX_PLAIN_TEXT_BYTES);

  const treeComponents = contentTreeComponentNames(contentTree);
  const requiredComponents = Array.from(
    new Set([...policyResult.usedComponents, ...treeComponents])
  ).sort();

  const sourceHash = computeSourceHash(content);
  const compilerConfigHash = computeCompilerConfigHash(
    rendererDomain,
    ALLOWED_COMPONENTS
  );

  const payloadBody: ArtifactPayloadBody = {
    contentKey,
    locale,
    contentTree,
    format: "content-tree",
    plainText,
    rawMdx: content,
    sourceHash,
    compilerVersion: AKSARA_COMPILER_VERSION,
    mdxCompilerVersion: MDX_COMPILER_VERSION,
    compilerConfigHash,
    rendererDomain,
    requiredComponents,
    compiledAt,
  };

  const canonicalBody = canonicalizeArtifactPayloadBody(payloadBody);
  enforceByteLimit(
    contentKey,
    "canonicalPayload",
    canonicalBody,
    MAX_CANONICAL_PAYLOAD_BYTES
  );

  const artifactHash = computeArtifactHash(payloadBody);

  const artifactPayload = ArtifactPayloadSchema.parse({
    ...payloadBody,
    artifactHash,
  });

  return {
    contentTree,
    plainText,
    sourceHash,
    compilerConfigHash,
    artifactHash,
    headings: policyResult.headings,
    metadata: policyResult.metadata,
    requiredComponents,
    artifactPayload,
  };
}

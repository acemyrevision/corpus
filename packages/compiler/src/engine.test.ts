import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  compileMdxContent,
  ContentTreeEvaluationError,
  ContentTreePolicyError,
  ExecutablePolicyError,
  ForbiddenExportError,
  ForbiddenImportError,
  InvalidMetadataError,
  UnsupportedComponentError,
} from "./index";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe("@acemyrevision/corpus-compiler — ADR 0001 Strict Content-Tree Compiler", () => {
  it("compiles reviewed MDX into a zero-legacy content-tree artifact without compiledCode", async () => {
    const source = `export const metadata = {
  title: "Cell Membranes",
  subject: "Cell Biology",
};

## Fluid Mosaic Model

Phospholipids form a bilayer with <InlineMath math="H_2O" /> outside.

<Callout type="tip">Key exam concept</Callout>
`;
    const result = await compileMdxContent({
      content: source,
      contentKey: "imat/biology/standard/notes/cell/membranes",
      locale: "en",
      rendererDomain: "materials",
    });

    expect(result.artifactPayload.format).toBe("content-tree");
    expect("compiledCode" in result.artifactPayload).toBe(false);
    expect(result.contentTree.$node).toBe("element");
    expect(result.contentTree.name).toBe("fragment");
    expect(result.metadata.title).toBe("Cell Membranes");
    expect(result.requiredComponents).toEqual(["Callout", "InlineMath"]);
    expect(result.plainText).toContain("Fluid Mosaic Model");
    expect(result.headings[0]?.slug).toBe("fluid-mosaic-model");
  });

  it("rejects EVERY body import statement including design-system imports (ADR 0001)", async () => {
    const source = `import { Callout } from "@repo/design-system/components/markdown/callout";

## Section
`;
    await expect(
      compileMdxContent({
        content: source,
        contentKey: "imat/test/imports",
        locale: "en",
      })
    ).rejects.toThrow(ForbiddenImportError);
  });

  it("rejects non-metadata exports and duplicate metadata declarations", async () => {
    await expect(
      compileMdxContent({
        content: `export const extra = 1;\n\n## Heading`,
        contentKey: "imat/test/export",
        locale: "en",
      })
    ).rejects.toThrow(ForbiddenExportError);

    await expect(
      compileMdxContent({
        content: `export const metadata = { title: "A" };\n\n## Heading\n\nexport const metadata = { title: "B" };`,
        contentKey: "imat/test/dup-meta",
        locale: "en",
      })
    ).rejects.toThrow(InvalidMetadataError);
  });

  it("rejects dynamic metadata expressions without using eval/new Function", async () => {
    await expect(
      compileMdxContent({
        content: `export const metadata = { title: process.env.SECRET };\n\n## Heading`,
        contentKey: "imat/test/dyn-meta",
        locale: "en",
      })
    ).rejects.toThrow(InvalidMetadataError);
  });

  it("rejects forbidden executable expressions and dangerous attributes", async () => {
    const forbiddenCases = [
      `## Bad\n\n{process.env.HOME}`,
      `## Bad\n\n{eval("1+1")}`,
      `## Bad\n\n{globalThis.fetch}`,
      `## Bad\n\n<Callout dangerouslySetInnerHTML={{ __html: "x" }} />`,
      `## Bad\n\n{({}).constructor}`,
    ];

    for (const content of forbiddenCases) {
      await expect(
        compileMdxContent({
          content,
          contentKey: "imat/test/exec-policy",
          locale: "en",
        })
      ).rejects.toThrow(ExecutablePolicyError);
    }
  });

  it("rejects unsupported custom JSX components while ignoring code blocks", async () => {
    await expect(
      compileMdxContent({
        content: `## Section\n\n<UnknownWidget />`,
        contentKey: "imat/test/bad-component",
        locale: "en",
      })
    ).rejects.toThrow(UnsupportedComponentError);

    const codeBlockRes = await compileMdxContent({
      content:
        "## Safe\n\n```tsx\nimport fs from 'node:fs';\n<UnknownWidget />\n```\n",
      contentKey: "imat/test/code-block",
      locale: "en",
    });
    expect(codeBlockRes.requiredComponents).toEqual([]);
  });

  it("compiles v0.2.0 pedagogical components and indexes term, title, and alt into plainText", async () => {
    const source = `export const metadata = {
  title: "Enzymes",
  subject: "Biological Molecules",
};

<LearningObjectives title="Syllabus Outcomes">
  <ul><li>Explain enzyme specificity.</li></ul>
</LearningObjectives>

<Definition term="Activation Energy" symbolOrFormula="E_a">
  Minimum energy required for a reaction.
</Definition>

<Figure src="https://example.com/enzyme.png" alt="Lock and key enzyme diagram" width={640} height={420}>
  Figure 1.1: Enzyme catalysis
</Figure>

<WorkedExample title="Initial Rate Calculation" marks={4}>
  <WorkedExampleProblem>Calculate the rate.</WorkedExampleProblem>
  <WorkedExampleSteps>
    <WorkedExampleStep title="Step 1: Divide by time">
      Use the gradient.
    </WorkedExampleStep>
  </WorkedExampleSteps>
  <WorkedExampleAnswer>0.5 mol/s</WorkedExampleAnswer>
</WorkedExample>

<PracticeQuestion questionType="mcq" marks={1} difficulty="medium">
  <PracticeQuestionPrompt>Which factor lowers activation energy?</PracticeQuestionPrompt>
  <PracticeQuestionExplanation>Enzymes provide an alternative pathway.</PracticeQuestionExplanation>
</PracticeQuestion>
`;

    const result = await compileMdxContent({
      content: source,
      contentKey: "igcse/biology/cie/notes/enzymes/action",
      locale: "en",
      rendererDomain: "materials",
    });

    expect(result.requiredComponents).toEqual([
      "Definition",
      "Figure",
      "LearningObjectives",
      "PracticeQuestion",
      "PracticeQuestionExplanation",
      "PracticeQuestionPrompt",
      "WorkedExample",
      "WorkedExampleAnswer",
      "WorkedExampleProblem",
      "WorkedExampleStep",
      "WorkedExampleSteps",
    ]);
    expect(result.plainText).toContain("Syllabus Outcomes");
    expect(result.plainText).toContain("Activation Energy");
    expect(result.plainText).toContain("Lock and key enzyme diagram");
    expect(result.plainText).toContain("Initial Rate Calculation");
    expect(result.plainText).toContain("Step 1: Divide by time");
    expect(result.plainText).toContain("Minimum energy required for a reaction.");
  });

  it("executes purely via AST with zero eval / new Function calls even when Function & eval throw EvalError (workerd simulation)", async () => {
    const blocked = () => {
      throw new EvalError(
        "Code generation from strings disallowed for this context"
      );
    };
    const functionSpy = vi
      .spyOn(globalThis, "Function")
      .mockImplementation(blocked as unknown as FunctionConstructor);
    const evalSpy = vi
      .spyOn(globalThis, "eval")
      .mockImplementation(blocked as unknown as typeof eval);

    try {
      const source = `export const metadata = {
  title: "Metabolic Pathways",
  subject: "Bioenergetics",
};

{/* Authoring comment should be ignored cleanly */}

## Glycolysis Overview

<ReactFlowDiagram
  chart={{
    nodes: [
      { id: "n1", label: "Glucose", position: { x: 0, y: -0 } },
      { id: "n2", label: "Pyruvate", position: { x: 240, y: 120 } },
    ],
    edges: [{ id: "e1", source: "n1", target: "n2", animated: true }],
  }}
/>

<Figure src="https://media.acemyrevision.com/glycolysis.png" alt="Glycolysis diagram" width={1100} height={620}>
  Net yield of 2 ATP per glucose.
</Figure>

<BlockMath math="\\Delta G^\\circ = -30.5\\text{ kJ mol}^{-1}" />

| Stage | Location | Net ATP |
| :--- | :---: | ---: |
| Glycolysis | Cytosol | 2 |
| Krebs Cycle | Matrix | 2 |

\`\`\`ts
const netAtp = 2;
\`\`\`

4. Oxidative phosphorylation
5. Chemiosmosis
`;

      const result = await compileMdxContent({
        content: source,
        contentKey: "imat/biology/standard/notes/bioenergetics/glycolysis-test",
        locale: "en",
        rendererDomain: "materials",
      });

      expect(functionSpy).not.toHaveBeenCalled();
      expect(evalSpy).not.toHaveBeenCalled();

      expect(result.requiredComponents).toEqual([
        "BlockMath",
        "Figure",
        "ReactFlowDiagram",
      ]);

      const elements = result.contentTree.children.filter(
        (c): c is Exclude<typeof c, string> => typeof c !== "string"
      );

      const flow = elements.find((e) => e.name === "ReactFlowDiagram");
      expect(flow?.props).toEqual({
        chart: {
          nodes: [
            { id: "n1", label: "Glucose", position: { x: 0, y: 0 } },
            { id: "n2", label: "Pyruvate", position: { x: 240, y: 120 } },
          ],
          edges: [{ id: "e1", source: "n1", target: "n2", animated: true }],
        },
      });
      // Verify -0 normalized to +0
      const n1Pos = (
        ((flow?.props.chart as any).nodes as any[])[0].position as {
          y: number;
        }
      ).y;
      expect(Object.is(n1Pos, 0)).toBe(true);

      const figure = elements.find((e) => e.name === "Figure");
      expect(figure?.props).toEqual({
        src: "https://media.acemyrevision.com/glycolysis.png",
        alt: "Glycolysis diagram",
        width: 1100,
        height: 620,
      });

      const table = elements.find((e) => e.name === "table");
      expect(table).toBeDefined();
      // Ensure no raw newline text children inside table/thead/tbody/tr
      expect(table?.children.every((c) => typeof c !== "string")).toBe(true);
      const thead = table?.children[0] as any;
      const headerRow = thead.children[0];
      expect(headerRow.children[0].props).toEqual({
        style: { textAlign: "left" },
      });
      expect(headerRow.children[1].props).toEqual({
        style: { textAlign: "center" },
      });
      expect(headerRow.children[2].props).toEqual({
        style: { textAlign: "right" },
      });

      const pre = elements.find((e) => e.name === "pre");
      const code = pre?.children[0] as any;
      expect(code.name).toBe("code");
      expect(code.props).toEqual({ className: "language-ts" });

      const ol = elements.find((e) => e.name === "ol");
      expect(ol?.props).toEqual({ start: "4" });
    } finally {
      functionSpy.mockRestore();
      evalSpy.mockRestore();
    }
  });

  it("enforces strict security and content-tree policies in pure-AST evaluation", async () => {
    // Forbidden intrinsic HTML elements
    for (const tag of ["<script>alert(1)</script>", "<iframe src='https://evil.test' />", "<form />"]) {
      await expect(
        compileMdxContent({
          content: tag,
          contentKey: "imat/test/forbidden-tag",
          locale: "en",
        })
      ).rejects.toThrow(ExecutablePolicyError);
    }

    // Dangerous attributes including expression-wrapped javascript:/data: URLs
    for (const mdx of [
      `<Callout onClick="alert(1)">x</Callout>`,
      `<a href="javascript:alert(1)">bad</a>`,
      `<a href={"javascript:alert(1)"}>bad</a>`,
      `<a href={"data:text/html,<script>alert(1)</script>"}>bad</a>`,
      `<Figure src="vbscript:msgbox(1)" alt="bad" />`,
    ]) {
      await expect(
        compileMdxContent({
          content: mdx,
          contentKey: "imat/test/dangerous-attr",
          locale: "en",
        })
      ).rejects.toThrow(ExecutablePolicyError);
    }

    // Reserved $node key rejected by serializeContentTree
    await expect(
      compileMdxContent({
        content: `<ReactFlowDiagram chart={{ $node: "element", name: "script" }} />`,
        contentKey: "imat/test/reserved-key",
        locale: "en",
      })
    ).rejects.toThrow(ContentTreePolicyError);

    // Non-finite numbers rejected
    for (const mdx of [
      `<Figure src="https://example.com/a.png" alt="a" width={NaN} />`,
      `<Figure src="https://example.com/a.png" alt="a" width={Infinity} />`,
      `<Figure src="https://example.com/a.png" alt="a" width={-Infinity} />`,
    ]) {
      await expect(
        compileMdxContent({
          content: mdx,
          contentKey: "imat/test/non-finite",
          locale: "en",
        })
      ).rejects.toThrow(ContentTreePolicyError);
    }

    // Sparse arrays rejected
    await expect(
      compileMdxContent({
        content: `<ReactFlowDiagram chart={{ nodes: [1, , 2] }} />`,
        contentKey: "imat/test/sparse-array",
        locale: "en",
      })
    ).rejects.toThrow(ContentTreePolicyError);

    // Dynamic / unsupported expressions rejected fail-closed
    for (const mdx of [
      `## Dynamic\n\n{unknownVariable}`,
      `## Dynamic\n\n{(() => "pwn")()}`,
      `## Dynamic\n\n{1 + 2}`,
      `<Callout title={new Date()}>x</Callout>`,
    ]) {
      await expect(
        compileMdxContent({
          content: mdx,
          contentKey: "imat/test/dynamic-expr",
          locale: "en",
        })
      ).rejects.toThrow(ContentTreeEvaluationError);
    }

    // Prototype escape in object literal rejected
    await expect(
      compileMdxContent({
        content: `<ReactFlowDiagram chart={{ ["__proto__"]: { polluted: true } }} />`,
        contentKey: "imat/test/proto-escape",
        locale: "en",
      })
    ).rejects.toThrow(ExecutablePolicyError);
  });

  it("contains zero runSync, @mdx-js/mdx, eval, or new Function references in compiler source", () => {
    const collectTs = (dir: string, out: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          collectTs(full, out);
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          out.push(full);
        }
      }
      return out;
    };

    const files = collectTs(__dirname);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const code = fs
        .readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/[^\n]*/g, "");
      expect(code).not.toMatch(/\brunSync\b/);
      expect(code).not.toMatch(/@mdx-js\/mdx/);
      expect(code).not.toMatch(/\bnew\s+Function\b/);
      expect(code).not.toMatch(/\beval\s*\(/);
    }
  });
});

import { describe, it, expect } from "vitest";
import { createAstParserSession, detectAstLanguage } from "../src/lib/index/treeSitterLoader.ts";
import { extractFileAst } from "../src/lib/index/extractors.ts";
import { resolveRepositoryImports } from "../src/lib/index/importResolver.ts";
import { isTestFile } from "../src/services/graphBuilder.js";

describe("M3.2–M3.3b Tree-sitter AST Extractors & Multi-Language Import Resolution", () => {
  it("extracts JS/TS/TSX/Python imports, symbols, line ranges, TODOs, and isolated per-function complexity", async () => {
    const session = await createAstParserSession();
    try {
      const tsCode = [
        '// TODO: refactor helper',
        'import { helper } from "@/utils/helper";',
        'import { missing } from "./does-not-exist";',
        'export function processOrder(x: number): number {',
        '  const nested = (y: number) => (y > 0 ? y : 0);', // inner function branch should NOT inflate outer
        '  if (x > 10 && nested(x) > 0) {',
        '    return x;',
        '  }',
        '  return 0;',
        '}',
      ].join("\n");

      const pyCode = [
        '# FIXME: handle edge case',
        'import os',
        'from .helpers import sanitize',
        'def compute(items):',
        '    if not items:',
        '        return 0',
        '    for item in items:',
        '        if item > 1 and item < 10:',
        '            return item',
        '    return 1',
      ].join("\n");

      const tsAst = session.parseWithTree("typescript", tsCode, (tree) =>
        extractFileAst("src/services/order.ts", "typescript", tsCode, tree)
      );
      expect(tsAst.todoCount).toBe(1);
      expect(tsAst.exportsCount).toBe(1);
      expect(tsAst.imports.map((i) => i.specifier)).toEqual(["@/utils/helper", "./does-not-exist"]);
      const outerFn = tsAst.symbols.find((s) => s.name === "processOrder");
      expect(outerFn).toBeDefined();
      expect(outerFn.startLine).toBe(4);
      expect(outerFn.endLine).toBe(10);
      // 1 base + if_statement (1) + && (1) = 3 (nested ternary stays in inner arrow function!)
      expect(outerFn.complexity).toBe(3);

      const pyAst = session.parseWithTree("python", pyCode, (tree) =>
        extractFileAst("pkg/core.py", "python", pyCode, tree)
      );
      expect(pyAst.todoCount).toBe(1);
      expect(pyAst.imports.map((i) => i.specifier)).toEqual(["os", ".helpers"]);
      const pyFn = pyAst.symbols.find((s) => s.name === "compute");
      expect(pyFn).toBeDefined();
      expect(pyFn.startLine).toBe(4);
      // 1 base + if (1) + for (1) + if (1) + `and` (1) = 5
      expect(pyFn.complexity).toBe(5);
    } finally {
      session.dispose();
    }
  });

  it("resolves JS/TS relative, ESM .js->.ts, barrel index, tsconfig paths, package exports, Python imports, unresolved & dead modules", async () => {
    const files = {
      "src/index.ts": 'import { App } from "./App";\nimport { missing } from "./ghost";\n',
      "src/App.tsx": 'import React from "react";\nimport { util } from "@/utils";\nimport { sub } from "@acme/demo/sub";\nexport const App = () => <div />;',
      "src/utils/index.ts": 'export const util = 1;',
      "src/sub/mod.ts": 'export const sub = 2;',
      "src/unusedHelper.ts": 'export const orphan = 3;',
      "tests/App.test.tsx": 'import { App } from "../src/App";\n',
      "pyapp/__init__.py": "",
      "pyapp/main.py": "import os\nfrom .utils import clean\nfrom pyapp.missing_mod import nope\n",
      "pyapp/utils.py": "def clean(x): return x\n",
    };

    const configFiles = new Map([
      [
        "tsconfig.json",
        `{
          // JSONC comment allowed
          "compilerOptions": {
            "baseUrl": ".",
            "paths": {
              "@/*": ["src/*"]
            },
          },
        }`,
      ],
      [
        "package.json",
        JSON.stringify({
          name: "@acme/demo",
          exports: {
            "./sub": {
              import: "./src/sub/mod.ts",
            },
          },
        }),
      ],
    ]);

    const session = await createAstParserSession();
    const extractions = [];
    try {
      for (const [filePath, text] of Object.entries(files)) {
        const lang = detectAstLanguage(filePath);
        if (!lang) continue;
        extractions.push(
          session.parseWithTree(lang, text, (tree) => extractFileAst(filePath, lang, text, tree))
        );
      }
    } finally {
      session.dispose();
    }

    const res = resolveRepositoryImports(extractions, Object.keys(files), configFiles, isTestFile);

    const edgePairs = res.importEdges.map((e) => `${e.sourcePath}->${e.targetPath}:${e.kind}`);
    expect(edgePairs).toContain("src/index.ts->src/App.tsx:relative");
    expect(edgePairs).toContain("src/App.tsx->src/utils/index.ts:alias");
    expect(edgePairs).toContain("src/App.tsx->src/sub/mod.ts:exports");
    expect(edgePairs).toContain("tests/App.test.tsx->src/App.tsx:relative");
    expect(edgePairs).toContain("pyapp/main.py->pyapp/utils.py:python");

    // External packages (`react`, `os`) must NOT appear in unresolvedImports
    const unresolvedSpecs = res.unresolvedImports.map((u) => u.specifier);
    expect(unresolvedSpecs).toContain("./ghost");
    expect(unresolvedSpecs).toContain("pyapp.missing_mod");
    expect(unresolvedSpecs).not.toContain("react");
    expect(unresolvedSpecs).not.toContain("os");

    // `src/unusedHelper.ts` has 0 inbound edges & is not an entrypoint/test
    expect(res.deadModuleCandidates).toContain("src/unusedHelper.ts");
    expect(res.deadModuleCandidates).not.toContain("src/index.ts");
    expect(res.deadModuleCandidates).not.toContain("tests/App.test.tsx");

    // Test-to-source mapping via AST import
    expect(res.testedSourcesByFile.get("tests/App.test.tsx")).toEqual(["src/App.tsx"]);
  });

  it("isolates sibling tsconfig path aliases (packages/app vs packages/app-legacy)", async () => {
    const files = {
      "packages/app/src/util.ts": "export const u = 1;",
      "packages/app-legacy/src/entry.ts": 'import { u } from "@/util";\n',
    };
    const configFiles = new Map([
      [
        "packages/app/tsconfig.json",
        JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }),
      ],
    ]);

    const session = await createAstParserSession();
    const extractions = [];
    try {
      for (const [p, text] of Object.entries(files)) {
        const lang = detectAstLanguage(p);
        extractions.push(session.parseWithTree(lang, text, (t) => extractFileAst(p, lang, text, t)));
      }
    } finally {
      session.dispose();
    }

    const res = resolveRepositoryImports(extractions, Object.keys(files), configFiles, isTestFile);
    expect(res.importEdges).toHaveLength(0);
    expect(res.unresolvedImports[0]?.sourcePath).toBe("packages/app-legacy/src/entry.ts");
  });
});

import fs from "node:fs";
import path from "node:path";
import { Language, Parser, type Tree } from "web-tree-sitter";

export type SupportedAstLanguage = "javascript" | "typescript" | "tsx" | "python";

const EXT_TO_AST_LANG: Record<string, SupportedAstLanguage> = {
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".py": "python",
  ".pyw": "python",
};

function getCoreWasmCandidates(): string[] {
  return [
    path.join(process.cwd(), "node_modules/web-tree-sitter/tree-sitter.wasm"),
    path.join(process.cwd(), "node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter.wasm"),
  ];
}

function getGrammarWasmMap(): Record<SupportedAstLanguage, string> {
  return {
    javascript: path.join(
      process.cwd(),
      "node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-javascript.wasm"
    ),
    typescript: path.join(
      process.cwd(),
      "node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm"
    ),
    tsx: path.join(
      process.cwd(),
      "node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-tsx.wasm"
    ),
    python: path.join(
      process.cwd(),
      "node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-python.wasm"
    ),
  };
}

interface LoadedRuntime {
  languages: Record<SupportedAstLanguage, Language>;
}

let runtimePromise: Promise<LoadedRuntime> | null = null;

function resolveCoreWasmPath(fileName: string): string {
  const dynamicCandidate = path.join(process.cwd(), "node_modules/web-tree-sitter", fileName);
  if (fs.existsSync(dynamicCandidate)) {
    return dynamicCandidate;
  }
  const staticCandidates = getCoreWasmCandidates();
  for (const candidate of staticCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return staticCandidates[0];
}

function resolveGrammarWasmPath(lang: SupportedAstLanguage): string {
  const map = getGrammarWasmMap();
  const candidate = map[lang];
  if (!fs.existsSync(candidate)) {
    throw new Error(`Missing pinned Tree-sitter WASM grammar at ${candidate}`);
  }
  return candidate;
}

export async function getTreeSitterRuntime(): Promise<LoadedRuntime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      await Parser.init({
        locateFile: (scriptName: string) => resolveCoreWasmPath(scriptName),
      });

      const [javascript, typescript, tsx, python] = await Promise.all([
        Language.load(resolveGrammarWasmPath("javascript")),
        Language.load(resolveGrammarWasmPath("typescript")),
        Language.load(resolveGrammarWasmPath("tsx")),
        Language.load(resolveGrammarWasmPath("python")),
      ]);

      return {
        languages: {
          javascript,
          typescript,
          tsx,
          python,
        },
      };
    })().catch((err) => {
      runtimePromise = null;
      throw err;
    });
  }
  return runtimePromise;
}

export function detectAstLanguage(filePath: string): SupportedAstLanguage | null {
  const base = filePath.split("/").pop() || "";
  const idx = base.lastIndexOf(".");
  if (idx < 0) return null;
  const ext = base.slice(idx).toLowerCase();
  return EXT_TO_AST_LANG[ext] || null;
}

export async function createAstParserSession(): Promise<{
  parseWithTree<T>(
    language: SupportedAstLanguage,
    sourceText: string,
    visitor: (tree: Tree, langObj: Language) => T
  ): T;
  dispose(): void;
}> {
  const runtime = await getTreeSitterRuntime();
  const parser = new Parser();

  return {
    parseWithTree<T>(
      language: SupportedAstLanguage,
      sourceText: string,
      visitor: (tree: Tree, langObj: Language) => T
    ): T {
      const langObj = runtime.languages[language];
      parser.setLanguage(langObj);
      const tree = parser.parse(sourceText);
      if (!tree) {
        throw new Error(`Tree-sitter failed to parse ${language} buffer`);
      }
      try {
        return visitor(tree, langObj);
      } finally {
        tree.delete();
      }
    },
    dispose() {
      parser.delete();
    },
  };
}

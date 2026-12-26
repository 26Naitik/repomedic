import type { Node as SyntaxNode, Tree } from "web-tree-sitter";
import type { SupportedAstLanguage } from "./treeSitterLoader.ts";

export interface ExtractedImport {
  specifier: string;
  line: number;
  kindHint: "es_import" | "reexport" | "require" | "dynamic_import" | "py_import" | "py_from";
  relativeDots?: number;
}

export interface ExtractedSymbol {
  name: string;
  kind: "function" | "class" | "method";
  startLine: number;
  endLine: number;
  complexity: number;
}

export interface FileAstExtraction {
  path: string;
  language: SupportedAstLanguage;
  lines: number;
  imports: ExtractedImport[];
  exportsCount: number;
  symbols: ExtractedSymbol[];
  todoCount: number;
}

const JS_FUNCTION_NODES = new Set([
  "function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
  "generator_function_declaration",
  "generator_function",
]);

const JS_BRANCH_NODES = new Set([
  "if_statement",
  "for_statement",
  "for_in_statement",
  "while_statement",
  "do_statement",
  "catch_clause",
  "ternary_expression",
  "conditional_expression",
  "switch_case",
]);

const PY_BRANCH_NODES = new Set([
  "if_statement",
  "elif_clause",
  "for_statement",
  "while_statement",
  "except_clause",
  "conditional_expression",
  "if_clause",
  "boolean_operator",
]);

const TODO_REGEX = /\b(TODO|FIXME)\b/;

function stripQuotes(raw: string): string {
  const t = raw.trim();
  if (
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith("'") && t.endsWith("'")) ||
    (t.startsWith("`") && t.endsWith("`"))
  ) {
    return t.slice(1, -1);
  }
  return t;
}

function getLineCount(sourceText: string): number {
  if (!sourceText) return 0;
  let lines = 1;
  for (let i = 0; i < sourceText.length; i += 1) {
    if (sourceText.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function countJsComplexity(fnNode: SyntaxNode): number {
  let complexity = 1;
  const stack: SyntaxNode[] = fnNode.namedChildren.filter((c): c is SyntaxNode => c !== null);
  while (stack.length > 0) {
    const curr = stack.pop()!;
    // Do not attribute nested callback/inner-function branches to outer function
    if (JS_FUNCTION_NODES.has(curr.type) || curr.type === "class_declaration") {
      continue;
    }
    if (JS_BRANCH_NODES.has(curr.type)) {
      complexity += 1;
    } else if (curr.type === "binary_expression") {
      const op = curr.childForFieldName("operator")?.text;
      if (op === "&&" || op === "||" || op === "??") {
        complexity += 1;
      }
    }
    const children = curr.namedChildren;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }
  return complexity;
}

function countPyComplexity(fnNode: SyntaxNode): number {
  let complexity = 1;
  const stack: SyntaxNode[] = fnNode.namedChildren.filter((c): c is SyntaxNode => c !== null);
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (curr.type === "function_definition" || curr.type === "class_definition") {
      continue;
    }
    if (PY_BRANCH_NODES.has(curr.type)) {
      complexity += 1;
    }
    const children = curr.namedChildren;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }
  return complexity;
}

function resolveJsFunctionName(node: SyntaxNode): string {
  const directName = node.childForFieldName("name")?.text;
  if (directName) return directName;
  const parent = node.parent;
  if (parent?.type === "variable_declarator") {
    const varName = parent.childForFieldName("name")?.text;
    if (varName) return varName;
  }
  if (parent?.type === "pair" || parent?.type === "property_assignment") {
    const key = parent.childForFieldName("key")?.text;
    if (key) return key;
  }
  if (parent?.type === "assignment_expression") {
    const left = parent.childForFieldName("left")?.text;
    if (left) return left.slice(0, 64);
  }
  return "(anonymous)";
}

export function extractFromJsTsTree(
  filePath: string,
  language: "javascript" | "typescript" | "tsx",
  sourceText: string,
  tree: Tree
): FileAstExtraction {
  const imports: ExtractedImport[] = [];
  const symbols: ExtractedSymbol[] = [];
  let exportsCount = 0;
  let todoCount = 0;

  const stack: SyntaxNode[] = [tree.rootNode];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const t = node.type;

    if (t === "comment") {
      if (TODO_REGEX.test(node.text)) todoCount += 1;
      continue;
    }

    if (t === "import_statement") {
      const sourceNode = node.childForFieldName("source");
      if (sourceNode) {
        const spec = stripQuotes(sourceNode.text);
        if (spec) {
          imports.push({
            specifier: spec,
            line: node.startPosition.row + 1,
            kindHint: "es_import",
          });
        }
      }
    } else if (t === "export_statement") {
      exportsCount += 1;
      const sourceNode = node.childForFieldName("source");
      if (sourceNode) {
        const spec = stripQuotes(sourceNode.text);
        if (spec) {
          imports.push({
            specifier: spec,
            line: node.startPosition.row + 1,
            kindHint: "reexport",
          });
        }
      }
    } else if (t === "call_expression") {
      const fnNode = node.childForFieldName("function");
      const argsNode = node.childForFieldName("arguments");
      const fnText = fnNode?.text;
      if ((fnText === "require" || fnNode?.type === "import") && argsNode) {
        const firstArg = argsNode.namedChildren[0];
        if (firstArg && (firstArg.type === "string" || firstArg.type === "template_string")) {
          const spec = stripQuotes(firstArg.text);
          if (spec && !spec.includes("${")) {
            imports.push({
              specifier: spec,
              line: node.startPosition.row + 1,
              kindHint: fnText === "require" ? "require" : "dynamic_import",
            });
          }
        }
      }
    } else if (t === "class_declaration") {
      const name = node.childForFieldName("name")?.text || "(anonymous class)";
      symbols.push({
        name,
        kind: "class",
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        complexity: 1,
      });
    } else if (JS_FUNCTION_NODES.has(t)) {
      const kind: ExtractedSymbol["kind"] = t === "method_definition" ? "method" : "function";
      symbols.push({
        name: resolveJsFunctionName(node),
        kind,
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        complexity: countJsComplexity(node),
      });
    }

    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }

  return {
    path: filePath,
    language,
    lines: getLineCount(sourceText),
    imports,
    exportsCount,
    symbols,
    todoCount,
  };
}

export function extractFromPythonTree(
  filePath: string,
  sourceText: string,
  tree: Tree
): FileAstExtraction {
  const imports: ExtractedImport[] = [];
  const symbols: ExtractedSymbol[] = [];
  let todoCount = 0;

  const stack: SyntaxNode[] = [tree.rootNode];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const t = node.type;

    if (t === "comment") {
      if (TODO_REGEX.test(node.text)) todoCount += 1;
      continue;
    }

    if (t === "import_statement") {
      for (const child of node.namedChildren) {
        if (!child) continue;
        if (child.type === "dotted_name") {
          imports.push({
            specifier: child.text.trim(),
            line: node.startPosition.row + 1,
            kindHint: "py_import",
          });
        } else if (child.type === "aliased_import") {
          const modName = child.childForFieldName("name")?.text;
          if (modName) {
            imports.push({
              specifier: modName.trim(),
              line: node.startPosition.row + 1,
              kindHint: "py_import",
            });
          }
        }
      }
    } else if (t === "import_from_statement") {
      const moduleNameNode = node.childForFieldName("module_name");
      let rawMod = "";
      let dots = 0;

      if (moduleNameNode) {
        const text = moduleNameNode.text.trim();
        const dotMatch = /^(\.+)(.*)$/.exec(text);
        if (dotMatch) {
          dots = dotMatch[1].length;
          rawMod = dotMatch[2] || "";
        } else {
          rawMod = text;
        }
      } else {
        // Fallback when `from . import foo` places relative_import before children
        const relNode = node.namedChildren.find((c) => c?.type === "relative_import");
        if (relNode) {
          const dotMatch = /^(\.+)(.*)$/.exec(relNode.text.trim());
          if (dotMatch) {
            dots = dotMatch[1].length;
            rawMod = dotMatch[2] || "";
          }
        }
      }

      if (dots > 0 || rawMod) {
        const spec = `${".".repeat(dots)}${rawMod}`;
        imports.push({
          specifier: spec,
          line: node.startPosition.row + 1,
          kindHint: "py_from",
          relativeDots: dots,
        });
      }
    } else if (t === "class_definition") {
      const name = node.childForFieldName("name")?.text || "(anonymous class)";
      symbols.push({
        name,
        kind: "class",
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        complexity: 1,
      });
    } else if (t === "function_definition") {
      const name = node.childForFieldName("name")?.text || "(anonymous)";
      const isMethod = node.parent?.parent?.type === "class_definition";
      symbols.push({
        name,
        kind: isMethod ? "method" : "function",
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        complexity: countPyComplexity(node),
      });
    }

    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }

  // Top-level named symbols serve as Python module exports
  const exportsCount = symbols.filter(
    (s) => s.kind !== "method" && !s.name.startsWith("_")
  ).length;

  return {
    path: filePath,
    language: "python",
    lines: getLineCount(sourceText),
    imports,
    exportsCount,
    symbols,
    todoCount,
  };
}

export function extractFileAst(
  filePath: string,
  language: SupportedAstLanguage,
  sourceText: string,
  tree: Tree
): FileAstExtraction {
  if (language === "python") {
    return extractFromPythonTree(filePath, sourceText, tree);
  }
  return extractFromJsTsTree(filePath, language, sourceText, tree);
}

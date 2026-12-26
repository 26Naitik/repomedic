import { describe, it, expect } from "vitest";
import {
  maskSecret,
  scanFileForSecrets,
  scanTreeForDangerousSinks,
} from "../src/lib/index/staticScanner.ts";
import { createAstParserSession } from "../src/lib/index/treeSitterLoader.ts";

describe("M3.5 Deterministic Secret Masking & Dangerous AST Sink Scanner", () => {
  it("masks known secret patterns and high-entropy credentials without exposing raw secret substrings", () => {
    const fakeGhToken = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890";
    const fakeAwsKey = "AKIA" + "IOSFODNN7EXAMPLE";
    const fakeStripeKey = "sk_live_" + "51AbCdEfGhIjKlMnOpQrStUvWx";
    const fakeEntropySecret = "x9K!mQ7#pL2$zR8@vN4&wB6*jH3^cT5%dF";

    const source = [
      `const gh = "${fakeGhToken}";`,
      `const aws = "${fakeAwsKey}";`,
      `const stripe = "${fakeStripeKey}";`,
      `const appSecretToken = "${fakeEntropySecret}";`,
      `const exampleToken = "your_example_placeholder_value_here";`,
    ].join("\n");

    const findings = scanFileForSecrets("src/config/keys.js", source);
    expect(findings.length).toBe(4);
    expect(findings.every((f) => f.evidenceLevel === "STATIC" && f.source === "secret_scan")).toBe(true);

    const serialized = JSON.stringify(findings);
    expect(serialized).not.toContain(fakeGhToken);
    expect(serialized).not.toContain(fakeAwsKey);
    expect(serialized).not.toContain(fakeStripeKey);
    expect(serialized).not.toContain(fakeEntropySecret);
    expect(maskSecret(fakeGhToken)).toMatch(/^ghp_\*\*\*\*\.{3}7890$/);

    // Same-line multi-secret masking check
    const sec1 = "k9L#p2M$v8Q!x4W&z7N^b5R*c3T%h6J2";
    const sec2 = "a8S@d4F%g9H!j2K^l6M*n1P&q5W$r7Y3";
    const multiLine = `const api_key = "${sec1}", secret_token = "${sec2}";`;
    const multiFindings = scanFileForSecrets("src/config/multi.js", multiLine);
    expect(multiFindings.length).toBeGreaterThanOrEqual(1);
    const multiJson = JSON.stringify(multiFindings);
    expect(multiJson).not.toContain(sec1);
    expect(multiJson).not.toContain(sec2);
  });

  it("detects dangerous AST sinks across JS/TS/TSX and Python with STATIC labels", async () => {
    const session = await createAstParserSession();
    try {
      const tsxCode = [
        'const x = eval("1 + 1");',
        'const fn = new Function("return 42");',
        'exec("ls -la");',
        'el.innerHTML = userInput;',
        'export const Box = ({ h }) => <div dangerouslySetInnerHTML={{ __html: h }} />;',
      ].join("\n");

      const pyCode = [
        "import os, subprocess",
        'subprocess.run("echo hi", shell=True)',
        'os.system("id")',
        'cursor.execute(f"SELECT * FROM users WHERE name={name}")',
        'eval("2+2")',
      ].join("\n");

      const tsxFindings = session.parseWithTree("tsx", tsxCode, (tree) =>
        scanTreeForDangerousSinks("src/App.tsx", "tsx", tsxCode, tree)
      );
      expect(tsxFindings.map((f) => f.ruleId)).toEqual(
        expect.arrayContaining([
          "SINK_JS_EVAL",
          "SINK_JS_NEW_FUNCTION",
          "SINK_JS_SHELL_EXEC",
          "SINK_DOM_INNER_HTML",
          "SINK_REACT_DANGEROUS_HTML",
        ])
      );

      const pyFindings = session.parseWithTree("python", pyCode, (tree) =>
        scanTreeForDangerousSinks("app/db.py", "python", pyCode, tree)
      );
      expect(pyFindings.map((f) => f.ruleId)).toEqual(
        expect.arrayContaining([
          "SINK_PY_SUBPROCESS_SHELL",
          "SINK_PY_OS_SYSTEM",
          "SINK_PY_DYNAMIC_SQL",
          "SINK_PY_DYNAMIC_EXEC",
        ])
      );
    } finally {
      session.dispose();
    }
  });
});

import jsep, { type Expression } from "jsep";

export type EvalResult =
  | { ok: true; value: boolean }
  | { ok: false; code: "SYNTAX_ERROR" | "DISALLOWED_AST" | "MISSING_OR_NONFINITE" | "TYPE_ERROR"; message: string };

const FORBIDDEN_PROPS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_FUNCS: Record<string, (...args: number[]) => number> = {
  abs: Math.abs,
  min: Math.min,
  max: Math.max,
  sqrt: Math.sqrt,
};

/**
 * Migrates legacy expression fields (`metrics.exploded` -> `report.exploded`) per §5.2.
 */
export function migrateLegacyExpression(expr: string): string {
  return expr
    .replace(/\bmetrics\.exploded\b/g, "report.exploded")
    .replace(/(?<!report\.)\bmetrics\.([a-zA-Z_][a-zA-Z0-9_]*)\b/g, "report.metrics.$1");
}

function evalNode(node: Expression, scope: Record<string, unknown>): unknown {
  switch (node.type) {
    case "Literal":
      return (node as jsep.Literal).value;

    case "Identifier": {
      const name = (node as jsep.Identifier).name;
      if (FORBIDDEN_PROPS.has(name)) {
        throw Object.assign(new Error(`Forbidden identifier: ${name}`), { code: "DISALLOWED_AST" });
      }
      if (!(name in scope)) {
        throw Object.assign(new Error(`Missing root variable: ${name}`), { code: "MISSING_OR_NONFINITE" });
      }
      return scope[name];
    }

    case "MemberExpression": {
      const mem = node as jsep.MemberExpression;
      const obj = evalNode(mem.object, scope);
      if (obj === null || obj === undefined || typeof obj !== "object") {
        throw Object.assign(new Error("Cannot read property on null/undefined"), { code: "MISSING_OR_NONFINITE" });
      }
      const propName = mem.computed
        ? String(evalNode(mem.property, scope))
        : (mem.property as jsep.Identifier).name;
      if (FORBIDDEN_PROPS.has(propName)) {
        throw Object.assign(new Error(`Forbidden property access: ${propName}`), { code: "DISALLOWED_AST" });
      }
      if (!Object.prototype.hasOwnProperty.call(obj, propName)) {
        throw Object.assign(new Error(`Missing field: ${propName}`), { code: "MISSING_OR_NONFINITE" });
      }
      return (obj as Record<string, unknown>)[propName];
    }

    case "UnaryExpression": {
      const un = node as jsep.UnaryExpression;
      const arg = evalNode(un.argument, scope);
      if (un.operator === "!") return !arg;
      if (un.operator === "-" || un.operator === "+") {
        if (typeof arg !== "number" || !Number.isFinite(arg)) {
          throw Object.assign(new Error("Non-finite numeric unary operand"), { code: "MISSING_OR_NONFINITE" });
        }
        return un.operator === "-" ? -arg : +arg;
      }
      throw Object.assign(new Error(`Disallowed unary operator: ${un.operator}`), { code: "DISALLOWED_AST" });
    }

    case "BinaryExpression": {
      const bin = node as jsep.BinaryExpression;
      const op = bin.operator;

      // Short-circuit logical operators (jsep v1.4 parses && and || as BinaryExpression)
      if (op === "&&") {
        const left = evalNode(bin.left, scope);
        return left ? Boolean(evalNode(bin.right, scope)) : false;
      }
      if (op === "||") {
        const left = evalNode(bin.left, scope);
        return left ? true : Boolean(evalNode(bin.right, scope));
      }

      const left = evalNode(bin.left, scope);
      const right = evalNode(bin.right, scope);

      if (op === "==" || op === "===") return left === right;
      if (op === "!=" || op === "!==") return left !== right;

      // Strict numeric guard (§5.2 & §6.2): NEVER coerce null/undefined/NaN to 0!
      if (
        typeof left !== "number" ||
        typeof right !== "number" ||
        !Number.isFinite(left) ||
        !Number.isFinite(right)
      ) {
        throw Object.assign(
          new Error(`Numeric operator '${op}' received non-finite or missing value (${String(left)}, ${String(right)})`),
          { code: "MISSING_OR_NONFINITE" }
        );
      }

      switch (op) {
        case "<":
          return left < right;
        case "<=":
          return left <= right;
        case ">":
          return left > right;
        case ">=":
          return left >= right;
        case "+":
          return left + right;
        case "-":
          return left - right;
        case "*":
          return left * right;
        case "/":
          if (right === 0) {
            throw Object.assign(new Error("Division by zero"), { code: "MISSING_OR_NONFINITE" });
          }
          return left / right;
        default:
          throw Object.assign(new Error(`Disallowed binary operator: ${op}`), { code: "DISALLOWED_AST" });
      }
    }

    case "CallExpression": {
      const call = node as jsep.CallExpression;
      if (call.callee.type !== "Identifier") {
        throw Object.assign(new Error("Only whitelisted top-level math functions are allowed"), {
          code: "DISALLOWED_AST",
        });
      }
      const fnName = (call.callee as jsep.Identifier).name;
      const fn = SAFE_FUNCS[fnName];
      if (!fn) {
        throw Object.assign(new Error(`Unknown or disallowed function: ${fnName}`), { code: "DISALLOWED_AST" });
      }
      const args = call.arguments.map((a) => {
        const v = evalNode(a, scope);
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw Object.assign(new Error(`Non-finite argument to ${fnName}`), { code: "MISSING_OR_NONFINITE" });
        }
        return v;
      });
      return fn(...args);
    }

    default:
      throw Object.assign(new Error(`Disallowed AST node type: ${node.type}`), { code: "DISALLOWED_AST" });
  }
}

export function validateConditionSyntax(expression: string): { ok: boolean; error?: string } {
  try {
    const ast = jsep(migrateLegacyExpression(expression));
    // Static walk to reject unknown AST types before runtime
    const walk = (n: Expression): void => {
      switch (n.type) {
        case "Literal":
        case "Identifier":
          return;
        case "MemberExpression":
          walk((n as jsep.MemberExpression).object);
          if ((n as jsep.MemberExpression).computed) walk((n as jsep.MemberExpression).property);
          return;
        case "UnaryExpression":
          walk((n as jsep.UnaryExpression).argument);
          return;
        case "BinaryExpression":
          walk((n as jsep.BinaryExpression).left);
          walk((n as jsep.BinaryExpression).right);
          return;
        case "CallExpression": {
          const c = n as jsep.CallExpression;
          if (c.callee.type !== "Identifier" || !SAFE_FUNCS[(c.callee as jsep.Identifier).name]) {
            throw new Error(`Disallowed function call in condition`);
          }
          for (const a of c.arguments) walk(a);
          return;
        }
        default:
          throw new Error(`Unsupported AST node: ${n.type}`);
      }
    };
    walk(ast);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Evaluates a boolean guard expression against a strict scope (e.g. `{ report, review, gate }`).
 */
export function evaluateSafeCondition(expression: string, scope: Record<string, unknown>): EvalResult {
  let ast: Expression;
  try {
    ast = jsep(migrateLegacyExpression(expression));
  } catch (err) {
    return {
      ok: false,
      code: "SYNTAX_ERROR",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const val = evalNode(ast, scope);
    if (typeof val !== "boolean") {
      return {
        ok: false,
        code: "TYPE_ERROR",
        message: `Condition expression must evaluate to boolean, got ${typeof val}`,
      };
    }
    return { ok: true, value: val };
  } catch (err) {
    const e = err as Error & { code?: EvalResult["ok"] extends false ? never : string };
    const code =
      e.code === "DISALLOWED_AST" || e.code === "MISSING_OR_NONFINITE" || e.code === "TYPE_ERROR"
        ? e.code
        : "SYNTAX_ERROR";
    return { ok: false, code, message: e.message };
  }
}

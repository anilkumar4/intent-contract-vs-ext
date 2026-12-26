import type { DiffHunkLine } from "../types";

export type Language = "js" | "python";
export type TokenKind = "identifier" | "number" | "string" | "punctuation";
export type Side = "add" | "delete";

export interface Token {
  value: string;
  kind: TokenKind;
  line: number;
  change: DiffHunkLine["kind"];
}

export interface Assertion {
  language: Language;
  target: string;
  matcher: string;
  tier?: 1 | 2 | 3;
  args: Token[][];
  negated: boolean;
  line: number;
  changed: boolean;
  source: Token[];
  approxValue?: string;
  relativeTolerance?: number;
  absoluteTolerance?: number;
}

export const tierOne = new Set([
  "toBe", "toEqual", "toStrictEqual", "toHaveBeenCalledWith", "toHaveBeenLastCalledWith", "toThrowError", "==", "!="
]);
export const tierTwo = new Set([
  "toMatchObject", "toContain", "toContainEqual", "toBeCloseTo", "toBeGreaterThan", "toBeLessThan",
  "toHaveBeenCalledTimes", "in"
]);
export const tierThree = new Set([
  "toBeDefined", "toBeTruthy", "toBeFalsy", "toBeNull", "toBeUndefined", "toHaveBeenCalled", "toBeInstanceOf", "is not None", "is None", "bool", "truthy"
]);

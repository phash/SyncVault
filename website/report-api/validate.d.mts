export interface ValidateLimits {
  descMin: number;
  descMax: number;
  contactMax: number;
  metaFields: number;
  metaValue: number;
  items: number;
  title: number;
  text: number;
}
export const LIMITS: ValidateLimits;
export type ValidateResult = { ok: true; value: unknown } | { ok: false; error: string };
export function validateReport(obj: unknown): ValidateResult;

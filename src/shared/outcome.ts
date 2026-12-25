export type Outcome<T, R extends string = string> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: R;
      readonly field?: string;
      readonly subject?: string;
    };

export function ok<T>(value: T): Outcome<T, never> {
  return { ok: true, value };
}

export function refuse<R extends string>(
  refusal: R,
  details: { readonly field?: string; readonly subject?: string } = {},
): Outcome<never, R> {
  return {
    ok: false,
    refusal,
    ...(details.field !== undefined ? { field: details.field } : {}),
    ...(details.subject !== undefined ? { subject: details.subject } : {}),
  };
}

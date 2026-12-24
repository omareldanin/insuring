import { BadRequestException } from "@nestjs/common";

/** An inclusive range such as an age band or a car value band. */
export type Span = { id?: number; from: number; to: number };

export type Overlap = {
  from: number;
  to: number;
  withFrom: number;
  withTo: number;
};

const overlapping = (a: Span, b: Span) => a.from <= b.to && b.from <= a.to;

/**
 * Ranges in `incoming` that overlap a saved range of the same segment, or an
 * earlier range in the same request. Saved ranges that `incoming` updates
 * (same id) are compared with their new values, not their old ones.
 */
export function rangeOverlaps(incoming: Span[], existing: Span[]): Overlap[] {
  const updated = new Set(
    incoming.map((r) => r.id).filter((id): id is number => id != null),
  );
  const saved = existing.filter((r) => r.id == null || !updated.has(r.id));
  const overlaps: Overlap[] = [];
  incoming.forEach((range, index) => {
    const hit =
      saved.find((other) => overlapping(range, other)) ??
      incoming.slice(0, index).find((other) => overlapping(range, other));
    if (hit)
      overlaps.push({
        from: range.from,
        to: range.to,
        withFrom: hit.from,
        withTo: hit.to,
      });
  });
  return overlaps;
}

export function assertValidRanges(incoming: Span[], existing: Span[]) {
  const invalid = incoming.find(
    (r) =>
      !Number.isSafeInteger(r.from) ||
      !Number.isSafeInteger(r.to) ||
      r.from < 0 ||
      r.to < r.from,
  );
  if (invalid)
    throw new BadRequestException({
      message: "A range must start at 0 or more and end at or after its start",
      code: "RULE_RANGE_INVALID",
      from: invalid.from,
      to: invalid.to,
    });

  const overlaps = rangeOverlaps(incoming, existing);
  if (overlaps.length)
    throw new BadRequestException({
      message: "These ranges overlap other ranges of the same plan",
      code: "RULE_OVERLAP",
      conflicts: overlaps.slice(0, 5),
    });
}

/** Car and life rules: a percentage of the insured value, above 0 and at most 100. */
export function assertPercent(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100)
    throw new BadRequestException({
      message: "The percentage must be more than 0 and at most 100",
      code: "RULE_VALUE_INVALID",
      kind: "percent",
    });
}

/** Health rules: a whole price in EGP, above 0. */
export function assertPrice(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new BadRequestException({
      message: "The price must be a whole number above 0",
      code: "RULE_VALUE_INVALID",
      kind: "price",
    });
}

export function groupBy<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = groups.get(k);
    if (list) list.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

export const carKey = (car: {
  makeId: number;
  modelId?: number | null;
  year?: number | null;
}) => `${car.makeId}-${car.modelId ?? "any"}-${car.year ?? "any"}`;

export const sameName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

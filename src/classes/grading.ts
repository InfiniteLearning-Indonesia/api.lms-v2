import { isHiddenItem } from './grading-visibility';

export interface GradingInput {
  programName?: string | null;
  rubrikAssessments: any[];
  competencyScores: { competencyId: string; score: number }[];
  assignmentScores: Map<string, number>;
  externalScores: Map<string, number>;
  isAttendanceCompetency?: (competencyId: string) => boolean;
}

export interface GradingAssessment {
  id: string;
  name: string;
  phase?: string;
  programCompetency?: { category?: string } | null;
  competencies?:
    | {
        competencyId: string;
        name?: string;
        competency?: { name: string };
        weight: number | string;
      }[]
    | null;
  subAssessments?:
    | {
        assessmentId: string;
        weight: number | string;
      }[]
    | null;
}

export interface GradingItem {
  id: string;
  name: string;
  category: 'Soft Skill' | 'Hard Skill';
  phase: 'Micro' | 'Massive';
  score: number;
  hasScore: boolean;
}

export interface GradingResult {
  microItems: GradingItem[];
  massiveItems: GradingItem[];
  totalMicroScore: number;
  totalMassiveScore: number;
  finalScore: number;
  predicate: 'With Distinction' | 'Very Good' | 'Good' | 'Satisfactory';
  missingMassiveCount: number;
  certificateMassiveReady: boolean;
}

export const MISSING_SCORE_FLOOR = 75;

function ensureMin(value: number): number {
  if (!value || Number.isNaN(value) || value < 65) return 65;
  return Math.min(100, Math.round(value * 10) / 10);
}

export function computeGrading(input: GradingInput): GradingResult {
  const assessments = input.rubrikAssessments as GradingAssessment[];
  const byId = new Map(assessments.map((ra) => [ra.id, ra]));
  const direct = new Map(
    input.competencyScores.map((cs) => [cs.competencyId, cs.score]),
  );
  const cache = new Map<string, { score: number; hasScore: boolean }>();

  // Keep raw component values until the displayed item is rounded and clamped.
  const calculate = (
    ra: GradingAssessment,
    visiting = new Set<string>(),
  ): { score: number; hasScore: boolean } => {
    if (input.externalScores.has(ra.id)) {
      return { score: Number(input.externalScores.get(ra.id)), hasScore: true };
    }
    if (visiting.has(ra.id)) {
      return { score: MISSING_SCORE_FLOOR, hasScore: false };
    }
    const cached = cache.get(ra.id);
    if (cached) return cached;
    const path = new Set(visiting).add(ra.id);
    let score = 0;
    let hasScore = false;
    const components = ra.competencies ?? [];
    const children = ra.subAssessments ?? [];
    for (const item of components) {
      const name = (item.name ?? item.competency?.name ?? '').toLowerCase();
      const value =
        direct.get(item.competencyId) ?? input.assignmentScores.get(name);
      const hasValue = value !== undefined && value !== null;
      if (hasValue) hasScore = true;
      score +=
        (hasValue ? Number(value) : 65) *
        (parseFloat(String(item.weight)) || 0);
    }
    // Subassessments are a fallback when no competency component has a score.
    if (!hasScore) {
      let childScore = 0;
      for (const item of children) {
        const target = byId.get(item.assessmentId);
        if (!target) continue;
        const child = calculate(target, path);
        if (!child.hasScore) continue;
        childScore += child.score * (parseFloat(String(item.weight)) || 0);
        hasScore = true;
      }
      if (hasScore) score = childScore;
    }
    const result = {
      score: hasScore || components.length ? score : MISSING_SCORE_FLOOR,
      hasScore,
    };
    cache.set(ra.id, result);
    return result;
  };

  const makeItem = (
    ra: GradingAssessment,
    phase: GradingItem['phase'],
  ): GradingItem => {
    const category = (ra.programCompetency?.category ?? '').toLowerCase();
    const name = ra.name.toLowerCase();
    const soft =
      category.includes('soft') ||
      [
        'cca',
        'communication',
        'collaboration',
        'adaptive',
        'project management',
        'leadership',
      ].some((keyword) => name.includes(keyword));
    const { score, hasScore } = calculate(ra);
    return {
      id: ra.id,
      name: ra.name,
      category: soft ? 'Soft Skill' : 'Hard Skill',
      phase,
      score: ensureMin(score),
      hasScore,
    };
  };
  const microItems = assessments
    .filter((ra) => !ra.phase || ra.phase === 'Micro')
    .map((ra) => makeItem(ra, 'Micro'));
  const massiveItems = assessments
    .filter((ra) => ra.phase === 'Massive')
    .map((ra) => makeItem(ra, 'Massive'));
  const average = (items: GradingItem[]): number =>
    ensureMin(
      items.length
        ? items.reduce((total, item) => total + item.score, 0) / items.length
        : MISSING_SCORE_FLOOR,
    );
  const totalMicroScore = average(microItems);
  const totalMassiveScore = average(massiveItems);
  // hasScore means any component contributed; it does not rule out a floor,
  // a partial subassessment graph, or an unphased assignment fallback.
  const nonMassiveCompetencies = new Set(
    assessments
      .filter((ra) => ra.phase !== 'Massive')
      .flatMap((ra) =>
        (ra.competencies ?? []).map((item) => item.competencyId),
      ),
  );
  const validScore = (value: unknown) =>
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100;
  const validWeights = (items: { weight: number | string }[]) =>
    items.every(
      (item) => Number.isFinite(Number(item.weight)) && Number(item.weight) > 0,
    ) &&
    Math.abs(items.reduce((sum, item) => sum + Number(item.weight), 0) - 1) <
      1e-8;
  const strictlyMassive = (
    ra: GradingAssessment,
    path = new Set<string>(),
  ): boolean => {
    if (ra.phase !== 'Massive' || path.has(ra.id)) return false;
    const result = calculate(ra);
    if (!result.hasScore || !validScore(result.score) || result.score < 65)
      return false;
    if (input.externalScores.has(ra.id))
      return validScore(input.externalScores.get(ra.id));
    const components = ra.competencies ?? [];
    const anyComponent = components.some((item) => {
      const value =
        direct.get(item.competencyId) ??
        input.assignmentScores.get(
          (item.name ?? item.competency?.name ?? '').toLowerCase(),
        );
      return value !== undefined && value !== null;
    });
    if (anyComponent) {
      return (
        validWeights(components) &&
        components.every(
          (item) =>
            !nonMassiveCompetencies.has(item.competencyId) &&
            validScore(direct.get(item.competencyId)),
        )
      );
    }
    const children = ra.subAssessments ?? [];
    const next = new Set(path).add(ra.id);
    return (
      children.length > 0 &&
      validWeights(children) &&
      children.every((item) => {
        const child = byId.get(item.assessmentId);
        return !!child && strictlyMassive(child, next);
      })
    );
  };
  const certificateMassiveReady =
    massiveItems.length > 0 &&
    massiveItems.every((item) => strictlyMassive(byId.get(item.id)!));
  const finalScore = average([...microItems, ...massiveItems]);
  const predicate =
    finalScore >= 90
      ? 'With Distinction'
      : finalScore >= 80
        ? 'Very Good'
        : finalScore >= 70
          ? 'Good'
          : 'Satisfactory';
  return {
    // Visibility affects returned rows only; aggregates retain all rubric items.
    microItems: microItems.filter(
      (item) => !isHiddenItem(input.programName, item.name),
    ),
    massiveItems: massiveItems.filter(
      (item) => !isHiddenItem(input.programName, item.name),
    ),
    totalMicroScore,
    totalMassiveScore,
    finalScore,
    predicate,
    missingMassiveCount: massiveItems.filter((item) => !item.hasScore).length,
    certificateMassiveReady,
  };
}

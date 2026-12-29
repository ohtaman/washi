/// <reference path="../raw.d.ts" />
import type {
  JudgeResult,
  Locale,
  ProblemCase,
  ProblemDefinition,
  ProblemMeta,
} from "../types.js";

export interface ProblemLocaleBundle {
  title: string;
  subtitle: string;
  learningGoal?: string;
  takeaway?: string;
  tags: string[];
  caseNames: string[];
}

export type RawProblemMeta = Omit<
  ProblemMeta,
  "title" | "subtitle" | "tags" | "learningGoal" | "takeaway"
>;

export interface RawProblemCase<TInput> {
  input: TInput;
  expectedOptimal: number;
}

export function createCachedMarkdownLoader(
  loaders: Record<Locale, () => Promise<string>>
): (locale: Locale) => Promise<string> {
  const cache = new Map<Locale, Promise<string>>();
  return (locale: Locale) => {
    let pending = cache.get(locale);
    if (!pending) {
      pending = loaders[locale]().catch((err) => {
        cache.delete(locale);
        throw err;
      });
      cache.set(locale, pending);
    }
    return pending;
  };
}

export function hydrateProblem<TInput, TOutput>(params: {
  rawMeta: unknown;
  rawCases: ReadonlyArray<RawProblemCase<TInput>>;
  locales: Record<Locale, ProblemLocaleBundle>;
  markdownLoaders: Record<Locale, () => Promise<string>>;
  editorialLoaders?: Record<Locale, () => Promise<string>>;
  washiStarter: string;
  washiSolution: string;
  pulpStarter?: string;
  pulpSolution?: string;
  judge: (input: TInput, output: TOutput, expectedOptimal: number, locale: Locale) => JudgeResult;
}): ProblemDefinition<TInput, TOutput> {
  const { rawMeta, rawCases, locales } = params;
  const metaBase = rawMeta as RawProblemMeta;
  const meta: ProblemMeta = {
    ...metaBase,
    title: {
      en: locales.en.title,
      ja: locales.ja.title,
      zh: locales.zh.title,
    },
    subtitle: {
      en: locales.en.subtitle,
      ja: locales.ja.subtitle,
      zh: locales.zh.subtitle,
    },
    ...(locales.en.learningGoal !== undefined &&
    locales.ja.learningGoal !== undefined &&
    locales.zh.learningGoal !== undefined
      ? {
          learningGoal: {
            en: locales.en.learningGoal,
            ja: locales.ja.learningGoal,
            zh: locales.zh.learningGoal,
          },
        }
      : {}),
    ...(locales.en.takeaway !== undefined &&
    locales.ja.takeaway !== undefined &&
    locales.zh.takeaway !== undefined
      ? {
          takeaway: {
            en: locales.en.takeaway,
            ja: locales.ja.takeaway,
            zh: locales.zh.takeaway,
          },
        }
      : {}),
    tags: {
      en: locales.en.tags,
      ja: locales.ja.tags,
      zh: locales.zh.tags,
    },
  };

  const cases: ProblemCase<TInput>[] = rawCases.map((c, idx) => ({
    name: {
      en: locales.en.caseNames[idx] ?? `Case ${idx + 1}`,
      ja: locales.ja.caseNames[idx] ?? `Case ${idx + 1}`,
      zh: locales.zh.caseNames[idx] ?? `Case ${idx + 1}`,
    },
    input: c.input,
    expectedOptimal: c.expectedOptimal,
  }));

  return {
    meta,
    loadMarkdown: createCachedMarkdownLoader(params.markdownLoaders),
    ...(params.editorialLoaders
      ? { loadEditorial: createCachedMarkdownLoader(params.editorialLoaders) }
      : {}),
    cases,
    washiStarter: params.washiStarter,
    washiSolution: params.washiSolution,
    pulpStarter: params.pulpStarter ?? "",
    pulpSolution: params.pulpSolution ?? "",
    judge: params.judge,
  };
}

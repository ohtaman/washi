import enLocale from "../locales/en.json";
import jaLocale from "../locales/ja.json";
import zhLocale from "../locales/zh.json";
import type { ChapterInfo, ParadigmId, PartId } from "../types.js";

const CHAPTER_SPEC: ReadonlyArray<{
  chapter: number;
  part: PartId;
  idRange: string;
  available: boolean;
  paradigms: ParadigmId[];
}> = [
  { chapter: 1, part: "foundations", idRange: "001–010", available: true, paradigms: ["LP", "MIP"] },
  { chapter: 2, part: "foundations", idRange: "011–020", available: true, paradigms: ["MIP"] },
  { chapter: 3, part: "foundations", idRange: "021–030", available: true, paradigms: ["LP", "MIP"] },
  { chapter: 4, part: "foundations", idRange: "031–040", available: true, paradigms: ["CP", "MIP"] },
  { chapter: 5, part: "foundations", idRange: "041–050", available: true, paradigms: ["SMT"] },
  { chapter: 6, part: "practice", idRange: "051–060", available: true, paradigms: ["LP", "MIP", "CP"] },
  { chapter: 7, part: "practice", idRange: "061–070", available: true, paradigms: ["LP", "MIP"] },
  { chapter: 8, part: "practice", idRange: "071–080", available: true, paradigms: ["MIP", "CP"] },
  { chapter: 9, part: "practice", idRange: "081–090", available: true, paradigms: ["LP", "MIP", "QP"] },
  { chapter: 10, part: "practice", idRange: "091–100", available: true, paradigms: ["LP", "MIP", "CP", "SMT"] },
];

type ChapterKey = keyof typeof enLocale.chapters;

export const CHAPTERS: ChapterInfo[] = CHAPTER_SPEC.map((spec) => {
  const key = String(spec.chapter) as ChapterKey;
  return {
    chapter: spec.chapter,
    part: spec.part,
    idRange: spec.idRange,
    available: spec.available,
    paradigms: spec.paradigms,
    title: {
      en: enLocale.chapters[key].title,
      ja: jaLocale.chapters[key].title,
      zh: zhLocale.chapters[key].title,
    },
    description: {
      en: enLocale.chapters[key].description,
      ja: jaLocale.chapters[key].description,
      zh: zhLocale.chapters[key].description,
    },
  };
});

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Answer, limits, names, pageKinds, type PageKind } from '@rcm/page-child-contract';
import type { Child, Limits, Outcome, Sandbox } from '@rcm/sandbox';

export interface SurveyPorts {
  /** The sandbox of a child that is written in Python. */
  pythonSandbox: Sandbox;
  /** The program of the child that draws pages. */
  pageDrawChild: Child;
  surveyLimits: Limits;
}

/** What a survey of the pages of one part may take. */
export const surveyLimits: Limits = {
  seconds: 120,
  memoryBytes: 2 * 1024 ** 3,
  outputBytes: limits.answer,
  answerBytes: limits.answer,
  processes: 4,
};

/** The page of a survey: its place from 1, and the points that it is drawn at. */
export type SurveyedPage = Surveyed['pages'][number];
type Surveyed = Extract<Answer, { outcome: 'surveyed' }>;
type Refused = Extract<Answer, { outcome: 'refused' }>;

export const hasPages = (kind: string): kind is PageKind =>
  (pageKinds as readonly string[]).includes(kind);

/** Asks the child for every page of the file at this path and the size of each. */
export const runSurvey = (
  { pythonSandbox, pageDrawChild, surveyLimits: limits }: SurveyPorts,
  path: string,
  kind: PageKind,
): Promise<Outcome<Surveyed | Refused>> =>
  pythonSandbox.run(
    pageDrawChild,
    { input: { path, request: { version: 1, mode: 'survey', kind } }, limits },
    async (outputDir) => {
      const answer = Answer.parse(
        JSON.parse(await readFile(join(outputDir, names.answer), 'utf8')),
      );
      if (!isOfSurvey(answer, kind)) throw new Error('file.survey.other_answer');
      return answer;
    },
  );

/** Whether a survey of this kind can answer so: other answers of the child are of a drawing. */
function isOfSurvey(answer: Answer, kind: PageKind): answer is Surveyed | Refused {
  if (answer.outcome === 'refused') {
    return answer.reason !== 'page_missing' && answer.reason !== 'over_draw_limit';
  }
  return answer.outcome === 'surveyed' && answer.kind === kind;
}

/** Why a file is refused that the survey refused, in the words of the record and of the child. */
export function refusalOfSurvey({ reason, limit }: Refused): { reason: string; cause: string } {
  return limit === undefined
    ? { reason: 'not_a_kind', cause: reason }
    : { reason: 'over_limit', cause: limit };
}

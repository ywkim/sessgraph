/**
 * 검색어의 낱말과 발췌 안의 일치 위치. 파일 I/O 없는 순수 함수
 * (docs/spec/20261015-1821-search-index.spec.md "검색어의 낱말", "화면").
 */

function isQuoted(query: string): boolean {
  return (
    query.length > 2 &&
    '"“'.includes(query[0]!) &&
    '"”'.includes(query[query.length - 1]!)
  );
}

/**
 * Spec "검색어의 낱말" — 공백으로 나눈 낱말(중복 제거). 검색어 전체가 큰따옴표
 * (곧은 `"`와 둥근 `“ ”`)로 감싸여 있으면 안쪽을 낱말 하나로 보고, 공백뿐인
 * 검색어는 그대로 낱말 하나다.
 */
export function searchTerms(query: string): string[] {
  if (isQuoted(query)) return [query.slice(1, -1)];
  const terms = [...new Set(query.split(/\s+/).filter((t) => t !== ""))];
  return terms.length > 0 ? terms : [query];
}

/** 한글 음절의 첫 자음(초성) 19자. 순서가 음절 코드의 배열 순서다. */
const INITIALS = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const SYLLABLE_BASE = 0xac00;
const SYLLABLES_PER_INITIAL = 588;

/** 다음 글자를 첫 자음까지만 친 낱말 (`하ㄴ` → `올` 뒤에 ㄹ로 시작하는 글자) */
export interface PartialTerm {
  /** 마지막 자음을 뺀 앞부분 */
  readonly prefix: string;
  /** 낱말 끝의 자음 그대로 */
  readonly jamo: string;
  /** 그 자음으로 시작하는 음절 범위의 처음과 끝 */
  readonly first: string;
  readonly last: string;
}

export interface QueryTerm {
  readonly term: string;
  /** null이면 글자 그대로만 찾는다 */
  readonly partial: PartialTerm | null;
}

/**
 * Spec "덜 친 마지막 글자" — 완성된 음절 바로 뒤에 첫 자음 하나로 끝나는 낱말이면
 * 그 조건, 아니면 null. `ㅋㅋ`처럼 앞도 자모인 낱말은 해당하지 않는다.
 */
function partialOf(term: string): PartialTerm | null {
  const jamo = term.slice(-1);
  const index = INITIALS.indexOf(jamo);
  if (index === -1 || !/[가-힣]$/.test(term.slice(0, -1))) return null;
  const start = SYLLABLE_BASE + index * SYLLABLES_PER_INITIAL;
  return {
    prefix: term.slice(0, -1),
    jamo,
    first: String.fromCharCode(start),
    last: String.fromCharCode(start + SYLLABLES_PER_INITIAL - 1),
  };
}

/** `searchTerms`의 낱말마다 덜 친 글자 조건. 큰따옴표 구절은 글자 그대로만 찾는다. */
export function queryTerms(query: string): QueryTerm[] {
  const quoted = isQuoted(query);
  return searchTerms(query).map((term) => ({
    term,
    partial: quoted ? null : partialOf(term),
  }));
}

/**
 * 소문자로 접은 `lowered`에서 `from` 뒤의 첫 일치 위치, 없으면 -1. 일치의 길이는
 * 덜 친 낱말이어도 `term.length`다.
 */
export function findTerm(
  lowered: string,
  { term, partial }: QueryTerm,
  from = 0,
): number {
  if (partial === null) return lowered.indexOf(term.toLowerCase(), from);
  const prefix = partial.prefix.toLowerCase();
  for (
    let i = lowered.indexOf(prefix, from);
    i !== -1;
    i = lowered.indexOf(prefix, i + 1)
  ) {
    const next = lowered.charAt(i + prefix.length);
    if (
      next === partial.jamo ||
      (next >= partial.first && next <= partial.last)
    ) {
      return i;
    }
  }
  return -1;
}

export interface TextSegment {
  readonly text: string;
  /** 검색어의 낱말과 일치하는 부분이면 true */
  readonly hit: boolean;
}

/**
 * 발췌를 검색어의 낱말과 일치하는 부분(대소문자 무시)과 아닌 부분으로 가른다.
 * 일치를 찾는 규칙은 발췌를 자르는 `excerptOf`와 같다: 낱말마다 `findTerm`으로
 * 찾고, 소문자로 바꾸면 길이가 달라지는 글자(예: `İ`)가 있으면 위치를 맞출 수
 * 없어 가르지 않는다. 이어 붙이면 언제나 `text`와 같다.
 */
export function highlightSegments(
  text: string,
  query: string,
): readonly TextSegment[] {
  const lowered = text.toLowerCase();
  if (lowered.length !== text.length) return [{ text, hit: false }];

  const ranges: Array<[number, number]> = [];
  for (const term of queryTerms(query)) {
    if (term.term === "") continue;
    for (
      let i = findTerm(lowered, term);
      i !== -1;
      i = findTerm(lowered, term, i + 1)
    ) {
      ranges.push([i, i + term.term.length]);
    }
  }
  if (ranges.length === 0) return [{ text, hit: false }];

  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  }

  const segments: TextSegment[] = [];
  let pos = 0;
  for (const [start, end] of merged) {
    if (start > pos)
      segments.push({ text: text.slice(pos, start), hit: false });
    segments.push({ text: text.slice(start, end), hit: true });
    pos = end;
  }
  if (pos < text.length) segments.push({ text: text.slice(pos), hit: false });
  return segments;
}
